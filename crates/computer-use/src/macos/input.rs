//! Synthetic pointer and keyboard input through `CGEvent` (§ 7.2).
//!
//! Every function here takes display points (already mapped from the observation
//! grid by the caller) and posts through one shared [`EventSource`]. Nothing holds
//! a key or button down across calls: a chord posts its own down/up pair and a drag
//! posts its own down/up pair, so `cu.stop` has nothing to release and a crash
//! cannot leave the user's mouse stuck.
//!
//! Keyboard input has two paths:
//!
//! * a chord whose key has a virtual key code goes through
//!   `CGEventCreateKeyboardEvent`, which is what applications match shortcuts
//!   against;
//! * text goes through `CGEventKeyboardSetUnicodeString` on a keyboard event pair,
//!   so characters that have no key on the current layout — and IME-hostile apps
//!   that only listen for committed text — still receive exactly what was asked
//!   for, without touching the pasteboard.
use std::ffi::c_void;

use crate::policy::{KeyChord, Modifier};
use crate::protocol::{MouseButton, ScrollUnit};

use super::cf::{Boolean, CGPoint, Cf};

/// `kCGMouseButtonLeft`.
pub const MOUSE_BUTTON_LEFT: u32 = 0;
/// `kCGMouseButtonRight`.
pub const MOUSE_BUTTON_RIGHT: u32 = 1;
/// `kCGMouseButtonCenter`.
pub const MOUSE_BUTTON_CENTER: u32 = 2;

/// `kCGEventMouseMoved`.
pub const EVENT_MOUSE_MOVED: u32 = 5;
/// `kCGEventLeftMouseDown`.
pub const EVENT_LEFT_MOUSE_DOWN: u32 = 1;
/// `kCGEventLeftMouseUp`.
pub const EVENT_LEFT_MOUSE_UP: u32 = 2;
/// `kCGEventRightMouseDown`.
pub const EVENT_RIGHT_MOUSE_DOWN: u32 = 3;
/// `kCGEventRightMouseUp`.
pub const EVENT_RIGHT_MOUSE_UP: u32 = 4;
/// `kCGEventOtherMouseDown`.
pub const EVENT_OTHER_MOUSE_DOWN: u32 = 25;
/// `kCGEventOtherMouseUp`.
pub const EVENT_OTHER_MOUSE_UP: u32 = 26;
/// `kCGEventLeftMouseDragged`.
pub const EVENT_LEFT_MOUSE_DRAGGED: u32 = 6;
/// `kCGEventRightMouseDragged`.
pub const EVENT_RIGHT_MOUSE_DRAGGED: u32 = 7;
/// `kCGEventOtherMouseDragged`.
pub const EVENT_OTHER_MOUSE_DRAGGED: u32 = 27;
/// `kCGScrollEventUnitLine`.
pub const SCROLL_UNIT_LINE: u32 = 1;
/// `kCGScrollEventUnitPage`.
pub const SCROLL_UNIT_PAGE: u32 = 2;
/// `kCGEventFlagMaskShift`.
pub const EVENT_FLAG_SHIFT: u64 = 1 << 17;
/// `kCGEventFlagMaskControl`.
pub const EVENT_FLAG_CONTROL: u64 = 1 << 18;
/// `kCGEventFlagMaskAlternate`.
pub const EVENT_FLAG_ALTERNATE: u64 = 1 << 19;
/// `kCGEventFlagMaskCommand`.
pub const EVENT_FLAG_COMMAND: u64 = 1 << 20;

/// `kCGMouseEventClickState`.
const CG_MOUSE_EVENT_CLICK_STATE: u32 = 1;
/// `kCGHIDEventTap`.
const HID_EVENT_TAP: u32 = 0;
/// `kCGEventSourceStateCombinedSessionState`.
const EVENT_SOURCE_COMBINED_SESSION_STATE: i32 = 0;

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGEventSourceCreate(state: i32) -> *mut c_void;
    fn CGEventCreateMouseEvent(
        source: *mut c_void,
        kind: u32,
        point: CGPoint,
        button: u32,
    ) -> *mut c_void;
    fn CGEventCreateScrollWheelEvent2(
        source: *mut c_void,
        units: u32,
        wheel_count: u32,
        wheel1: i32,
        wheel2: i32,
        wheel3: i32,
    ) -> *mut c_void;
    fn CGEventCreateKeyboardEvent(source: *mut c_void, code: u16, down: Boolean) -> *mut c_void;
    fn CGEventKeyboardSetUnicodeString(event: *mut c_void, length: usize, string: *const u16);
    fn CGEventSetFlags(event: *mut c_void, flags: u64);
    fn CGEventSetIntegerValueField(event: *mut c_void, field: u32, value: i64);
    fn CGEventSetLocation(event: *mut c_void, location: CGPoint);
    fn CGEventPost(tap: u32, event: *mut c_void);
}

/// The event source every synthetic event is posted through.
pub struct EventSource {
    raw: *mut c_void,
}

impl EventSource {
    /// A source that shares the combined session state, so the events carry the
    /// same modifier state the user currently holds.
    pub fn new() -> Option<Self> {
        // SAFETY: the state id is a documented enum value; the return is +1 or NULL.
        let raw = unsafe { CGEventSourceCreate(EVENT_SOURCE_COMBINED_SESSION_STATE) };
        (!raw.is_null()).then_some(Self { raw })
    }

    /// Posts one mouse event at `point`, with the modifier keys `flags` held.
    pub fn post_mouse(&self, kind: u32, point: CGPoint, button: u32, click_state: i64, flags: u64) {
        // SAFETY: `self.raw` is a live CGEventSource and `kind` a mouse event type.
        let event = unsafe { CGEventCreateMouseEvent(self.raw, kind, point, button) };
        if event.is_null() {
            return;
        }
        // The wrapper owns the +1 event, so it is posted and released exactly once.
        let Some(event) = Cf::owned(event.cast_const()) else {
            return;
        };
        // SAFETY: the event is live for the whole scope. Setting the click state is
        // what makes a double click a double click for the target app; the flags are
        // what make a modified click a modified click.
        unsafe {
            if click_state > 0 {
                CGEventSetIntegerValueField(
                    event.raw_mut(),
                    CG_MOUSE_EVENT_CLICK_STATE,
                    click_state,
                );
            }
            if flags != 0 {
                CGEventSetFlags(event.raw_mut(), flags);
            }
            CGEventPost(HID_EVENT_TAP, event.raw_mut());
        }
    }

    /// Posts one scroll wheel event at `point`, in line or page units.
    pub fn post_scroll(&self, units: u32, delta_x: i32, delta_y: i32, at: CGPoint) {
        // SAFETY: `self.raw` is a live source; two wheels is the maximum this
        // backend uses and the remaining wheel argument is ignored.
        let event =
            unsafe { CGEventCreateScrollWheelEvent2(self.raw, units, 2, delta_y, delta_x, 0) };
        if event.is_null() {
            return;
        }
        let Some(event) = Cf::owned(event.cast_const()) else {
            return;
        };
        // SAFETY: the event is live; the location decides which view receives the
        // scroll, and the wrapper releases the reference when it drops.
        unsafe {
            CGEventSetLocation(event.raw_mut(), at);
            CGEventPost(HID_EVENT_TAP, event.raw_mut());
        }
    }

    /// Posts one key down or key up for a virtual key code, with modifier flags.
    pub fn post_key(&self, code: u16, down: bool, flags: u64) {
        // SAFETY: `self.raw` is live and `code` is a virtual key code.
        let event = unsafe { CGEventCreateKeyboardEvent(self.raw, code, u8::from(down)) };
        if event.is_null() {
            return;
        }
        let Some(event) = Cf::owned(event.cast_const()) else {
            return;
        };
        // SAFETY: the event is live and `flags` is a CGEventFlags bitmask.
        unsafe {
            CGEventSetFlags(event.raw_mut(), flags);
            CGEventPost(HID_EVENT_TAP, event.raw_mut());
        }
    }

    /// Posts `utf16` as one key down/up pair.
    ///
    /// The pair carries no key code, so the text arrives through the
    /// layout-independent path instead of being mapped to physical keys.
    pub fn post_unicode(&self, utf16: &[u16], flags: u64) {
        if utf16.is_empty() {
            return;
        }
        let length = utf16.len();
        for down in [true, false] {
            // SAFETY: a virtual key code of 0 is what the Unicode path uses; the
            // text is attached below and the code itself is never resolved.
            let event = unsafe { CGEventCreateKeyboardEvent(self.raw, 0, u8::from(down)) };
            if event.is_null() {
                continue;
            }
            let Some(event) = Cf::owned(event.cast_const()) else {
                continue;
            };
            // SAFETY: the event is live, `utf16` outlives the call, and `length`
            // matches the number of UniChar values to copy.
            unsafe {
                CGEventKeyboardSetUnicodeString(event.raw_mut(), length, utf16.as_ptr());
                CGEventSetFlags(event.raw_mut(), flags);
                CGEventPost(HID_EVENT_TAP, event.raw_mut());
            }
        }
    }
}

/// Canonical chord names (from `policy::KEY_NAMES`) mapped to `kVK_*` codes on the
/// ANSI layout. The same order as the policy table so the two lists can be read
/// against each other.
pub const NAMED_KEYS: [(&str, u16); 14] = [
    ("ENTER", 0x24),
    ("TAB", 0x30),
    ("ESC", 0x35),
    ("SPACE", 0x31),
    ("BACKSPACE", 0x33),
    ("DELETE", 0x75),
    ("UP", 0x7E),
    ("DOWN", 0x7D),
    ("LEFT", 0x7B),
    ("RIGHT", 0x7C),
    ("HOME", 0x73),
    ("END", 0x77),
    ("PAGEUP", 0x74),
    ("PAGEDOWN", 0x79),
];

/// Virtual key code for a canonical named key.
pub fn named_key_code(name: &str) -> Option<u16> {
    NAMED_KEYS
        .iter()
        .find(|(candidate, _)| *candidate == name)
        .map(|(_, code)| *code)
}

/// Virtual key code for a single character, using the ANSI layout positions the
/// chord vocabulary is defined in terms of. `None` means the character has no key
/// on that layout and has to travel through the Unicode path instead.
pub fn key_code_for_char(ch: char) -> Option<u16> {
    let upper = ch.to_ascii_uppercase();
    let code = match upper {
        'A' => 0x00,
        'S' => 0x01,
        'D' => 0x02,
        'F' => 0x03,
        'H' => 0x04,
        'G' => 0x05,
        'Z' => 0x06,
        'X' => 0x07,
        'C' => 0x08,
        'V' => 0x09,
        'B' => 0x0B,
        'Q' => 0x0C,
        'W' => 0x0D,
        'E' => 0x0E,
        'R' => 0x0F,
        'Y' => 0x10,
        'T' => 0x11,
        '1' => 0x12,
        '2' => 0x13,
        '3' => 0x14,
        '4' => 0x15,
        '6' => 0x16,
        '5' => 0x17,
        '=' => 0x18,
        '9' => 0x19,
        '7' => 0x1A,
        '-' => 0x1B,
        '8' => 0x1C,
        '0' => 0x1D,
        ']' => 0x1E,
        'O' => 0x1F,
        'U' => 0x20,
        '[' => 0x21,
        'I' => 0x22,
        'P' => 0x23,
        'L' => 0x25,
        'J' => 0x26,
        '\'' => 0x27,
        'K' => 0x28,
        ';' => 0x29,
        '\\' => 0x2A,
        ',' => 0x2B,
        '/' => 0x2C,
        'N' => 0x2D,
        'M' => 0x2E,
        '.' => 0x2F,
        ' ' => 0x31,
        '`' => 0x32,
        _ => return None,
    };
    Some(code)
}

/// `CGEventFlags` bitmask for our modifier vocabulary.
pub fn flags_for(modifiers: &[Modifier]) -> u64 {
    modifiers.iter().fold(0u64, |flags, modifier| {
        flags
            | match modifier {
                Modifier::Ctrl => EVENT_FLAG_CONTROL,
                Modifier::Alt => EVENT_FLAG_ALTERNATE,
                Modifier::Shift => EVENT_FLAG_SHIFT,
                Modifier::Meta => EVENT_FLAG_COMMAND,
            }
    })
}

/// Splits text into the UTF-16 chunks one keyboard event may carry.
///
/// `CGEventKeyboardSetUnicodeString` takes a short string, and a surrogate pair
/// must not be split across two events, so chunks are cut at code points and never
/// split a pair.
pub fn utf16_chunks(text: &str) -> Vec<Vec<u16>> {
    /// Maximum UTF-16 units per event; comfortably inside the documented limit and
    /// large enough that typing a paragraph is not thousands of events.
    const MAX_UNITS: usize = 20;
    let mut chunks = Vec::new();
    let mut current: Vec<u16> = Vec::new();
    for ch in text.chars() {
        let mut buffer = [0u16; 2];
        let units = ch.encode_utf16(&mut buffer);
        if current.len() + units.len() > MAX_UNITS && !current.is_empty() {
            chunks.push(std::mem::take(&mut current));
        }
        current.extend_from_slice(units);
    }
    if !current.is_empty() {
        chunks.push(current);
    }
    chunks
}

/// Moves the pointer.
pub fn move_to(source: &EventSource, point: CGPoint) {
    source.post_mouse(EVENT_MOUSE_MOVED, point, MOUSE_BUTTON_LEFT, 0, 0);
}

/// Clicks `count` times at `point`, with `modifiers` held down.
pub fn click(
    source: &EventSource,
    point: CGPoint,
    button: MouseButton,
    modifiers: &[Modifier],
    count: u8,
) {
    let flags = flags_for(modifiers);
    // Middle and the two side buttons travel as "other" mouse buttons; CoreGraphics
    // numbers them 2 (centre), 3 (back) and 4 (forward). Apps that do not use them
    // simply ignore the events.
    let (down, up, cg_button) = match button {
        MouseButton::Left => (
            EVENT_LEFT_MOUSE_DOWN,
            EVENT_LEFT_MOUSE_UP,
            MOUSE_BUTTON_LEFT,
        ),
        MouseButton::Right => (
            EVENT_RIGHT_MOUSE_DOWN,
            EVENT_RIGHT_MOUSE_UP,
            MOUSE_BUTTON_RIGHT,
        ),
        MouseButton::Middle => (EVENT_OTHER_MOUSE_DOWN, EVENT_OTHER_MOUSE_UP, 2),
        MouseButton::Back => (EVENT_OTHER_MOUSE_DOWN, EVENT_OTHER_MOUSE_UP, 3),
        MouseButton::Forward => (EVENT_OTHER_MOUSE_DOWN, EVENT_OTHER_MOUSE_UP, 4),
    };
    move_to(source, point);
    let count = count.max(1);
    for click_state in 1..=count {
        let state = i64::from(click_state);
        source.post_mouse(down, point, cg_button, state, flags);
        source.post_mouse(up, point, cg_button, state, flags);
    }
}

/// Drags through `points` with the left button held.
pub fn drag(source: &EventSource, points: &[CGPoint]) {
    let Some(first) = points.first().copied() else {
        return;
    };
    let Some(last) = points.last().copied() else {
        return;
    };
    move_to(source, first);
    source.post_mouse(EVENT_LEFT_MOUSE_DOWN, first, MOUSE_BUTTON_LEFT, 1, 0);
    for point in points.iter().skip(1) {
        source.post_mouse(EVENT_LEFT_MOUSE_DRAGGED, *point, MOUSE_BUTTON_LEFT, 1, 0);
    }
    source.post_mouse(EVENT_LEFT_MOUSE_UP, last, MOUSE_BUTTON_LEFT, 1, 0);
}

/// Scrolls at `point`. `scroll_y` becomes the vertical wheel and `scroll_x` the
/// horizontal one, with the sign unchanged; `unit` selects line or page steps.
pub fn scroll(
    source: &EventSource,
    point: CGPoint,
    scroll_x: f64,
    scroll_y: f64,
    unit: Option<ScrollUnit>,
) {
    let units = match unit {
        Some(ScrollUnit::Page) => SCROLL_UNIT_PAGE,
        Some(ScrollUnit::Line) | None => SCROLL_UNIT_LINE,
    };
    source.post_scroll(units, int_delta(scroll_x), int_delta(scroll_y), point);
}

fn int_delta(value: f64) -> i32 {
    if !value.is_finite() {
        return 0;
    }
    let rounded = value.round();
    if rounded > f64::from(i32::MAX) {
        i32::MAX
    } else if rounded < f64::from(i32::MIN) {
        i32::MIN
    } else {
        rounded as i32
    }
}

/// Types `text` through the Unicode path.
pub fn type_text(source: &EventSource, text: &str) -> bool {
    let chunks = utf16_chunks(text);
    if chunks.is_empty() {
        return false;
    }
    for chunk in &chunks {
        source.post_unicode(chunk, 0);
    }
    true
}

/// Presses one chord: modifiers are set as flags, the key itself is either a
/// virtual key code or a Unicode character.
pub fn press_chord(source: &EventSource, chord: &KeyChord) -> bool {
    let flags = flags_for(&chord.modifiers);
    if let Some(code) = named_key_code(&chord.key) {
        source.post_key(code, true, flags);
        source.post_key(code, false, flags);
        return true;
    }
    let mut characters = chord.key.chars();
    let (Some(character), None) = (characters.next(), characters.next()) else {
        return false;
    };
    match key_code_for_char(character) {
        Some(code) => {
            source.post_key(code, true, flags);
            source.post_key(code, false, flags);
            true
        }
        // No key on this layout: send the character itself, with the flags so a
        // modified chord still arrives as one gesture.
        None => {
            let mut buffer = [0u16; 2];
            let units = character.encode_utf16(&mut buffer);
            source.post_unicode(units, flags);
            true
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_named_key_table_covers_the_policy_vocabulary() {
        // Every canonical name resolves, and to a distinct code.
        let mut codes = Vec::new();
        for (name, code) in NAMED_KEYS.iter() {
            assert_eq!(named_key_code(name), Some(*code), "{name}");
            assert!(!codes.contains(code), "{name} reuses a key code");
            codes.push(*code);
        }
        assert_eq!(NAMED_KEYS.len(), 14);
        assert_eq!(named_key_code("ENTER"), Some(0x24));
        assert_eq!(named_key_code("TAB"), Some(0x30));
        assert_eq!(named_key_code("ESC"), Some(0x35));
        assert_eq!(named_key_code("BACKSPACE"), Some(0x33));
        assert_eq!(named_key_code("DELETE"), Some(0x75));
        assert_eq!(named_key_code("PAGEDOWN"), Some(0x79));
        assert_eq!(named_key_code("F13"), None);
        // Aliases are normalized by `policy`, so they are not key names here.
        assert_eq!(named_key_code("RETURN"), None);
    }

    #[test]
    fn single_characters_map_to_ansi_key_positions() {
        assert_eq!(key_code_for_char('A'), Some(0x00));
        assert_eq!(key_code_for_char('a'), Some(0x00));
        assert_eq!(key_code_for_char('Z'), Some(0x06));
        assert_eq!(key_code_for_char('1'), Some(0x12));
        assert_eq!(key_code_for_char('0'), Some(0x1D));
        assert_eq!(key_code_for_char(' '), Some(0x31));
        assert_eq!(key_code_for_char('-'), Some(0x1B));
        // Characters with no key on the ANSI layout fall back to the Unicode path.
        assert_eq!(key_code_for_char('中'), None);
        assert_eq!(key_code_for_char('é'), None);
        assert_eq!(key_code_for_char('\n'), None);
    }

    #[test]
    fn modifiers_become_cg_event_flags() {
        assert_eq!(flags_for(&[]), 0);
        assert_eq!(flags_for(&[Modifier::Ctrl]), EVENT_FLAG_CONTROL);
        assert_eq!(flags_for(&[Modifier::Shift]), EVENT_FLAG_SHIFT);
        assert_eq!(flags_for(&[Modifier::Alt]), EVENT_FLAG_ALTERNATE);
        assert_eq!(flags_for(&[Modifier::Meta]), EVENT_FLAG_COMMAND);
        assert_eq!(
            flags_for(&[Modifier::Ctrl, Modifier::Shift]),
            EVENT_FLAG_CONTROL | EVENT_FLAG_SHIFT
        );
        assert_eq!(
            flags_for(&[Modifier::Meta, Modifier::Alt]),
            EVENT_FLAG_COMMAND | EVENT_FLAG_ALTERNATE
        );
        // The documented values, so a wrong constant cannot pass.
        assert_eq!(EVENT_FLAG_SHIFT, 0x0002_0000);
        assert_eq!(EVENT_FLAG_CONTROL, 0x0004_0000);
        assert_eq!(EVENT_FLAG_ALTERNATE, 0x0008_0000);
        assert_eq!(EVENT_FLAG_COMMAND, 0x0010_0000);
    }

    #[test]
    fn text_is_chunked_without_splitting_a_surrogate_pair() {
        assert!(utf16_chunks("").is_empty());
        assert_eq!(utf16_chunks("abc"), vec![vec![0x61, 0x62, 0x63]]);
        let long = "x".repeat(45);
        let chunks = utf16_chunks(&long);
        assert_eq!(chunks.len(), 3);
        assert_eq!(
            chunks.iter().map(Vec::len).sum::<usize>(),
            long.chars().count()
        );
        assert!(chunks.iter().all(|chunk| chunk.len() <= 20));

        // Nineteen characters plus one emoji (two UTF-16 units) do not fit one
        // event, and the pair is never split.
        let with_emoji = format!("{}😀", "y".repeat(19));
        let chunks = utf16_chunks(&with_emoji);
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0].len(), 19);
        assert_eq!(chunks[1].len(), 2);
        assert_eq!(String::from_utf16(&chunks[1]).unwrap_or_default(), "😀");
    }

    #[test]
    fn scroll_deltas_are_rounded_and_clamped() {
        assert_eq!(int_delta(0.0), 0);
        assert_eq!(int_delta(-3.4), -3);
        assert_eq!(int_delta(2.6), 3);
        assert_eq!(int_delta(f64::NAN), 0);
        assert_eq!(int_delta(f64::INFINITY), 0);
        assert_eq!(int_delta(1e30), i32::MAX);
        assert_eq!(int_delta(-1e30), i32::MIN);
    }
}
