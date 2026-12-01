//! Application identity and launch (§ 9.1, § 7.2 `launch_app`).
//!
//! Window titles are not app identity, so the deny list and the observation's
//! `app.id` use the real bundle identifier: libproc gives the executable path,
//! the path gives the outermost `.app` bundle, and CFBundle reads
//! `CFBundleIdentifier` out of its Info.plist. LaunchServices does the reverse for
//! `launch_app`, so nothing here spawns a process directly.
//!
//! An app that is not a bundle (a bare binary, a shell script) resolves to `None`
//! and the caller falls back to the window owner's display name, which the deny
//! list also understands.
use std::ffi::c_void;
use std::ptr;

use super::cf::{cf_string, pid_t, Cf};

/// `kCFURLPOSIXPathStyle`.
const CF_URL_POSIX_PATH_STYLE: isize = 0;
/// `PROC_PIDPATHINFO_MAXSIZE` is 4096 on macOS; the buffer is that size.
const MAX_PATH_BYTES: usize = 4096;

// `proc_pidpath` lives in libproc, which ships inside libSystem and is therefore
// already linked into every process.
extern "C" {
    fn proc_pidpath(pid: pid_t, buffer: *mut c_void, size: u32) -> i32;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFBundleCreate(allocator: *const c_void, url: *const c_void) -> *const c_void;
    fn CFBundleGetIdentifier(bundle: *const c_void) -> *const c_void;
    fn CFURLCreateWithFileSystemPath(
        allocator: *const c_void,
        path: *const c_void,
        style: isize,
        is_directory: u8,
    ) -> *const c_void;
}

#[link(name = "CoreServices", kind = "framework")]
extern "C" {
    fn LSCopyApplicationURLsForBundleIdentifier(
        bundle_id: *const c_void,
        error: *mut *const c_void,
    ) -> *const c_void;
    fn LSOpenCFURLRef(url: *const c_void, launched: *mut *const c_void) -> i32;
}

/// Bundle identifier and `.app` path of one process.
pub fn identity(pid: i32) -> Option<(String, String)> {
    if pid <= 0 {
        return None;
    }
    let mut buffer = vec![0u8; MAX_PATH_BYTES];
    // SAFETY: `buffer` has room for `size` bytes and libproc writes at most that.
    let written = unsafe {
        proc_pidpath(
            pid,
            buffer.as_mut_ptr().cast::<c_void>(),
            u32::try_from(buffer.len()).ok()?,
        )
    };
    if written <= 0 {
        return None;
    }
    let end = buffer
        .iter()
        .position(|byte| *byte == 0)
        .unwrap_or(buffer.len());
    let executable = std::str::from_utf8(&buffer[..end]).ok()?;
    let bundle_path = bundle_path_of(executable)?;
    let identifier = bundle_identifier(bundle_path)?;
    Some((identifier, bundle_path.to_string()))
}

/// The outermost `.app` directory containing `executable`.
pub fn bundle_path_of(executable: &str) -> Option<&str> {
    let marker = executable.find(".app/")?;
    let end = marker + ".app".len();
    Some(&executable[..end])
}

fn bundle_identifier(bundle_path: &str) -> Option<String> {
    let path = cf_string(bundle_path)?;
    // SAFETY: a POSIX path style with `is_directory = 1` is the documented way to
    // build a file URL for a bundle.
    let url = Cf::owned(unsafe {
        CFURLCreateWithFileSystemPath(ptr::null(), path.raw(), CF_URL_POSIX_PATH_STYLE, 1)
    })?;
    // SAFETY: `url` is a live CFURL pointing at an existing directory.
    let bundle = Cf::owned(unsafe { CFBundleCreate(ptr::null(), url.raw()) })?;
    // SAFETY: `bundle` is a live CFBundle; the identifier it returns is borrowed
    // from the bundle, so it is retained before the bundle drops.
    let retained =
        unsafe { Cf::borrowed(CFBundleGetIdentifier(bundle.raw())) }.and_then(|id| id.retained());
    retained?.as_string()
}

/// Opens an installed application by bundle identifier through LaunchServices.
pub fn open(bundle_id: &str) -> bool {
    let Some(identifier) = cf_string(bundle_id) else {
        return false;
    };
    // SAFETY: `identifier` is a live CFString and a NULL error out-pointer is allowed.
    let urls =
        unsafe { LSCopyApplicationURLsForBundleIdentifier(identifier.raw(), ptr::null_mut()) };
    let Some(urls) = Cf::owned(urls) else {
        return false;
    };
    let Some(url) = urls.array_at(0) else {
        return false;
    };
    // SAFETY: `url` is a live CFURL of an application bundle; the launched
    // out-pointer is allowed to be NULL.
    unsafe { LSOpenCFURLRef(url.raw(), ptr::null_mut()) == 0 }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_outermost_app_bundle_is_extracted_from_an_executable_path() {
        assert_eq!(
            bundle_path_of("/Applications/Notes.app/Contents/MacOS/Notes"),
            Some("/Applications/Notes.app")
        );
        // A helper nested inside an app belongs to the outer bundle.
        assert_eq!(
            bundle_path_of(
                "/Applications/PI-Desktop.app/Contents/Frameworks/Helper.app/Contents/MacOS/Helper"
            ),
            Some("/Applications/PI-Desktop.app")
        );
        // A bare binary is not a bundle.
        assert_eq!(bundle_path_of("/usr/bin/true"), None);
        assert_eq!(bundle_path_of("/tmp/app.bundle/x"), None);
    }
}
