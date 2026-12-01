//! CoreFoundation values and the shared C value types.
//!
//! CoreFoundation is the memory model every other Apple framework speaks: an
//! `AXUIElement` is a CFType, a window description is a CFDictionary, a PNG is a
//! CFMutableData. This module owns the two things that are easy to get wrong —
//! reference counting and type-tagging — and nothing else:
//!
//! * [`Cf`] records whether the reference it holds is +1 (release on drop) or
//!   borrowed (retained on the way in), so no caller can double-free or leak;
//! * every accessor checks the object's `CFGetTypeID` first, so a misused value
//!   returns `None` instead of crashing inside a C function that assumed a type.
//!
//! The geometry structs live here too: `CGPoint`, `CGSize` and `CGRect` are plain
//! C values passed by value through most of these APIs, and naming them once keeps
//! the ABI in one place.
#![allow(non_camel_case_types)] // C type names stay verbatim so each declaration can be checked against the headers.
#![allow(non_snake_case)] // Same reason: `CFStringCreateWithBytes` must read like the header.
#![allow(clippy::upper_case_acronyms)] // `CGRect`, `CFArray`, `AXValue` are the names in the SDK.

use std::ffi::{c_char, c_void};
use std::ptr;

/// `CFIndex` is a signed machine word.
pub type CFIndex = isize;
/// `Boolean` is a one-byte `unsigned char`, not Rust's `bool`.
pub type Boolean = u8;
/// `pid_t` for the AX API.
pub type pid_t = i32;
/// `CGDirectDisplayID`.
pub type CGDirectDisplayID = u32;
/// `CGWindowID`.
pub type CGWindowID = u32;

/// `kCFStringEncodingUTF8`.
const CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
/// `kCFNumberDoubleType`.
const CF_NUMBER_DOUBLE_TYPE: i32 = 13;
/// `kCFNumberSInt32Type`.
const CF_NUMBER_SINT32_TYPE: i32 = 3;

/// A single string is bounded before it is decoded, so one hostile accessibility
/// value cannot make the backend allocate for megabytes.
const MAX_CF_STRING_BYTES: CFIndex = 64 * 1024;

#[repr(C)]
#[derive(Debug, Clone, Copy, Default, PartialEq)]
/// `CGPoint`: display points, origin top-left of the primary display, y down.
pub struct CGPoint {
    pub x: f64,
    pub y: f64,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default, PartialEq)]
/// `CGSize`, in display points.
pub struct CGSize {
    pub width: f64,
    pub height: f64,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default, PartialEq)]
/// `CGRect`, in display points.
pub struct CGRect {
    pub origin: CGPoint,
    pub size: CGSize,
}

impl CGRect {
    /// `CGRectNull`: the documented bounds argument for "capture the window's own
    /// rectangle". CoreGraphics tests the origin against infinity, not the size.
    pub fn null() -> Self {
        Self {
            origin: CGPoint {
                x: f64::INFINITY,
                y: f64::INFINITY,
            },
            size: CGSize::default(),
        }
    }

    /// Whether `point` lies inside the rectangle (edges included).
    pub fn contains(&self, point: CGPoint) -> bool {
        point.x >= self.origin.x
            && point.y >= self.origin.y
            && point.x <= self.origin.x + self.size.width
            && point.y <= self.origin.y + self.size.height
    }

    /// Centre of the rectangle.
    pub fn center(&self) -> CGPoint {
        CGPoint {
            x: self.origin.x + self.size.width / 2.0,
            y: self.origin.y + self.size.height / 2.0,
        }
    }
}

/// `CFArrayCallBacks`. Only ever passed by pointer, so its layout never has to be
/// named; declaring it opaque keeps that honest.
#[repr(C)]
pub struct CFArrayCallBacks {
    _opaque: [u8; 0],
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(value: *const c_void);
    fn CFRetain(value: *const c_void) -> *const c_void;
    fn CFGetTypeID(value: *const c_void) -> usize;
    fn CFStringGetTypeID() -> usize;
    fn CFNumberGetTypeID() -> usize;
    fn CFBooleanGetTypeID() -> usize;
    fn CFArrayGetTypeID() -> usize;
    fn CFDictionaryGetTypeID() -> usize;
    fn CFDataGetTypeID() -> usize;
    fn CFStringCreateWithBytes(
        allocator: *const c_void,
        bytes: *const u8,
        num_bytes: CFIndex,
        encoding: u32,
        external: Boolean,
    ) -> *const c_void;
    fn CFStringGetLength(string: *const c_void) -> CFIndex;
    fn CFStringGetMaximumSizeForEncoding(length: CFIndex, encoding: u32) -> CFIndex;
    fn CFStringGetCString(
        string: *const c_void,
        buffer: *mut c_char,
        size: CFIndex,
        encoding: u32,
    ) -> Boolean;
    fn CFArrayGetCount(array: *const c_void) -> CFIndex;
    fn CFArrayGetValueAtIndex(array: *const c_void, index: CFIndex) -> *const c_void;
    fn CFArrayCreate(
        allocator: *const c_void,
        values: *const *const c_void,
        count: CFIndex,
        callbacks: *const CFArrayCallBacks,
    ) -> *const c_void;
    fn CFDictionaryGetValue(dictionary: *const c_void, key: *const c_void) -> *const c_void;
    fn CFNumberCreate(allocator: *const c_void, kind: i32, value: *const c_void) -> *const c_void;
    fn CFNumberGetValue(number: *const c_void, kind: i32, value: *mut c_void) -> Boolean;
    fn CFBooleanGetValue(boolean: *const c_void) -> Boolean;
    fn CFDataCreateMutable(allocator: *const c_void, capacity: CFIndex) -> *mut c_void;
    fn CFDataGetLength(data: *const c_void) -> CFIndex;
    fn CFDataGetBytePtr(data: *const c_void) -> *const u8;
    static kCFTypeArrayCallBacks: CFArrayCallBacks;
}

/// Which CoreFoundation type a [`Cf`] holds, as far as this module cares.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    String,
    Number,
    Boolean,
    Array,
    Dictionary,
    Data,
    /// An object of a type this module does not name (AXUIElement, CGImage, …).
    Other,
}

/// One CoreFoundation object plus the ownership bit that decides whether dropping
/// it releases the reference.
pub struct Cf {
    raw: *const c_void,
    owned: bool,
}

impl Cf {
    pub(crate) fn owned(raw: *const c_void) -> Option<Self> {
        (!raw.is_null()).then_some(Self { raw, owned: true })
    }

    pub(crate) fn borrowed(raw: *const c_void) -> Option<Self> {
        (!raw.is_null()).then_some(Self { raw, owned: false })
    }

    /// Raw pointer for the few declarations that need a `CFTypeRef`.
    pub(crate) fn raw(&self) -> *const c_void {
        self.raw
    }

    /// Raw pointer for the declarations that take a mutable CF type
    /// (`CFMutableData`, `CGImageDestination`) the caller owns.
    pub(crate) fn raw_mut(&self) -> *mut c_void {
        self.raw.cast_mut()
    }

    /// A second reference that outlives the original.
    pub fn retained(&self) -> Option<Self> {
        // SAFETY: `self.raw` is a valid CoreFoundation object for the lifetime of
        // `self`, which is the only way this type can be constructed.
        let raw = unsafe { CFRetain(self.raw) };
        Self::owned(raw)
    }

    /// The CoreFoundation type of this object.
    pub fn kind(&self) -> Kind {
        // SAFETY: every constructor proves this is a live CoreFoundation object.
        let type_id = unsafe { CFGetTypeID(self.raw) };
        // Each `GetTypeID` is a pure identity lookup with no arguments to get wrong.
        if type_id == unsafe { CFStringGetTypeID() } {
            Kind::String
        } else if type_id == unsafe { CFNumberGetTypeID() } {
            Kind::Number
        } else if type_id == unsafe { CFBooleanGetTypeID() } {
            Kind::Boolean
        } else if type_id == unsafe { CFArrayGetTypeID() } {
            Kind::Array
        } else if type_id == unsafe { CFDictionaryGetTypeID() } {
            Kind::Dictionary
        } else if type_id == unsafe { CFDataGetTypeID() } {
            Kind::Data
        } else {
            Kind::Other
        }
    }

    /// Decoded UTF-8 text, or `None` when this is not a string or it does not fit
    /// the size bound.
    pub fn as_string(&self) -> Option<String> {
        if self.kind() != Kind::String {
            return None;
        }
        // SAFETY: `kind` proved this is a CFString.
        let length = unsafe { CFStringGetLength(self.raw) };
        if length < 0 {
            return None;
        }
        // SAFETY: same CFString; a character count is a valid argument.
        let capacity =
            unsafe { CFStringGetMaximumSizeForEncoding(length, CF_STRING_ENCODING_UTF8) };
        if !(0..=MAX_CF_STRING_BYTES).contains(&capacity) {
            return None;
        }
        let mut buffer = vec![0u8; usize::try_from(capacity).ok()?.saturating_add(1)];
        let size = CFIndex::try_from(buffer.len()).ok()?;
        // SAFETY: `buffer` has room for `capacity + 1` bytes and CFStringGetCString
        // writes at most that many, including the trailing NUL.
        let converted = unsafe {
            CFStringGetCString(
                self.raw,
                buffer.as_mut_ptr().cast::<c_char>(),
                size,
                CF_STRING_ENCODING_UTF8,
            )
        };
        if converted == 0 {
            return None;
        }
        let end = buffer.iter().position(|byte| *byte == 0)?;
        buffer.truncate(end);
        String::from_utf8(buffer).ok()
    }

    /// Numeric value, or `None` when this is not a number.
    pub fn as_f64(&self) -> Option<f64> {
        if self.kind() != Kind::Number {
            return None;
        }
        let mut out = 0f64;
        // SAFETY: `kind` proved this is a CFNumber, and `f64` matches the
        // `kCFNumberDoubleType` request CFNumberGetValue writes.
        let ok = unsafe {
            CFNumberGetValue(
                self.raw,
                CF_NUMBER_DOUBLE_TYPE,
                ptr::addr_of_mut!(out).cast::<c_void>(),
            )
        };
        (ok != 0).then_some(out)
    }

    /// Boolean value, or `None` when this is not a CFBoolean.
    pub fn as_bool(&self) -> Option<bool> {
        if self.kind() != Kind::Boolean {
            return None;
        }
        // SAFETY: `kind` proved this is a CFBoolean.
        Some(unsafe { CFBooleanGetValue(self.raw) } != 0)
    }

    /// Element count for an array, `0` for anything else.
    pub fn array_len(&self) -> usize {
        if self.kind() != Kind::Array {
            return 0;
        }
        // SAFETY: `kind` proved this is a CFArray.
        let count = unsafe { CFArrayGetCount(self.raw) };
        usize::try_from(count).unwrap_or(0)
    }

    /// One array element, retained so it outlives the array.
    pub fn array_at(&self, index: usize) -> Option<Self> {
        if index >= self.array_len() {
            return None;
        }
        let index = CFIndex::try_from(index).ok()?;
        // SAFETY: `index` is inside the array's bounds, so the returned reference
        // is a live object owned by the array.
        let borrowed = unsafe { CFArrayGetValueAtIndex(self.raw, index) };
        Self::borrowed(borrowed)?.retained()
    }

    /// One dictionary value by string key, retained.
    pub fn dict_get(&self, key: &str) -> Option<Self> {
        if self.kind() != Kind::Dictionary {
            return None;
        }
        let key = cf_string(key)?;
        // SAFETY: both arguments are live CoreFoundation objects of the declared
        // types (CFDictionary and CFString).
        let borrowed = unsafe { CFDictionaryGetValue(self.raw, key.raw()) };
        Self::borrowed(borrowed)?.retained()
    }

    /// Bytes of a CFData, copied out.
    pub fn data_bytes(&self) -> Option<Vec<u8>> {
        if self.kind() != Kind::Data {
            return None;
        }
        // SAFETY: `kind` proved this is a CFData.
        let length = unsafe { CFDataGetLength(self.raw) };
        let length = usize::try_from(length).ok()?;
        if length == 0 {
            return Some(Vec::new());
        }
        // SAFETY: a CFData's byte pointer is valid for exactly `length` bytes, and
        // the copy below happens before the object can be released.
        let bytes = unsafe { CFDataGetBytePtr(self.raw) };
        if bytes.is_null() {
            return None;
        }
        // SAFETY: as above — `bytes` covers `length` readable bytes.
        Some(unsafe { std::slice::from_raw_parts(bytes, length) }.to_vec())
    }
}

impl Drop for Cf {
    fn drop(&mut self) {
        if self.owned && !self.raw.is_null() {
            // SAFETY: `owned` is only set by a +1 constructor, so this releases
            // exactly the reference this value holds.
            unsafe { CFRelease(self.raw) };
        }
    }
}

/// A CFString for `text`, or `None` when the text contains an interior NUL that
/// CFStringCreateWithBytes would reject.
pub fn cf_string(text: &str) -> Option<Cf> {
    let length = CFIndex::try_from(text.len()).ok()?;
    // SAFETY: `text` is a valid slice of exactly `length` bytes.
    let raw = unsafe {
        CFStringCreateWithBytes(
            ptr::null(),
            text.as_ptr(),
            length,
            CF_STRING_ENCODING_UTF8,
            0,
        )
    };
    Cf::owned(raw)
}

/// A CFNumber holding a 32-bit unsigned integer, the shape CoreGraphics uses for
/// window ids inside a window-list array.
pub fn cf_number(value: u32) -> Option<Cf> {
    // SAFETY: `value` is a u32 matching `kCFNumberSInt32Type`, and the out-pointer
    // addresses exactly that scalar.
    let raw = unsafe {
        CFNumberCreate(
            ptr::null(),
            CF_NUMBER_SINT32_TYPE,
            ptr::addr_of!(value).cast::<c_void>(),
        )
    };
    Cf::owned(raw)
}

/// The CoreFoundation type identifier of an object.
pub fn type_id(value: &Cf) -> usize {
    // SAFETY: `value` is a live CoreFoundation object for the lifetime of `self`.
    unsafe { CFGetTypeID(value.raw()) }
}

/// A CFArray that retains `values`, the shape CoreGraphics takes for window ids.
pub fn cf_array(values: &[*const c_void]) -> Option<Cf> {
    let count = CFIndex::try_from(values.len()).ok()?;
    // SAFETY: `values` points at `count` live CF objects and `kCFTypeArrayCallBacks`
    // retains each of them, so the array owns its own references.
    let raw = unsafe {
        CFArrayCreate(
            ptr::null(),
            values.as_ptr(),
            count,
            ptr::addr_of!(kCFTypeArrayCallBacks),
        )
    };
    Cf::owned(raw)
}

/// An empty `CFMutableData`, the sink ImageIO encodes into.
pub fn cf_mutable_data() -> Option<Cf> {
    // SAFETY: a 0-capacity mutable CFData is a valid, empty buffer.
    let raw = unsafe { CFDataCreateMutable(ptr::null(), 0) };
    Cf::owned(raw)
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFBooleanTrue: *const c_void;
    static kCFBooleanFalse: *const c_void;
}

/// `kCFBooleanTrue` / `kCFBooleanFalse`. Both are immutable singletons, so a
/// retained reference is as good as the constant itself.
pub fn cf_boolean(value: bool) -> Option<Cf> {
    // SAFETY: both statics are the singleton CFBooleans CoreFoundation owns.
    let raw = unsafe {
        if value {
            kCFBooleanTrue
        } else {
            kCFBooleanFalse
        }
    };
    Cf::borrowed(raw)?.retained()
}
