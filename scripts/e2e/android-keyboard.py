"""E2E-221a: run on an Android 16 emulator with an open chat or sign-in sheet."""

import argparse
import re
import subprocess
import xml.etree.ElementTree as ET


parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("serial", help="ADB serial of the test emulator")
parser.add_argument("screen", choices=["composer", "sign-in"])
args = parser.parse_args()
if not re.fullmatch(r"emulator-\d+", args.serial):
    parser.error("Use a test emulator")


def adb(*command):
    return subprocess.check_output(["adb", "-s", args.serial, *command], text=True, timeout=15)


def controls():
    # UI Automator waits for the window to settle, including the tab bar transition.
    xml = adb("exec-out", "uiautomator", "dump", "/dev/tty").split("</hierarchy>")[0]
    nodes = ET.fromstring(xml + "</hierarchy>").iter("node")
    app = [n for n in nodes if n.get("package") == "top.jjkets.piharbor.mobile"]
    def find(kind, label, attribute="content-desc"):
        for node in app:
            if node.get("class") == f"android.widget.{kind}" and node.get(attribute) == label:
                return node
        raise AssertionError(f"Missing {label} ({kind}); open {args.screen} in English")

    if args.screen == "sign-in":
        return [find("EditText", "Password"), find("TextView", "Password", "text")]
    return [find("EditText", "Write a message…"), find("Button", "Send")]


def bounds(node):
    return tuple(map(int, re.findall(r"-?\d+", node.attrib["bounds"])))


def keyboard_top():
    display = adb("shell", "dumpsys", "window", "displays")
    frame = re.search(r"type=ime frame=\[\d+,(\d+)\].* visible=true", display)
    return int(frame[1]) if frame else None


def tap(node):
    left, top, right, bottom = bounds(node)
    adb("shell", "input", "tap", str((left + right) // 2), str((top + bottom) // 2))


before = controls()
assert keyboard_top() is None, "Start with the keyboard dismissed"
bottom = bounds(before[0])[3]
tap(before[0])
visible = controls()
ime = keyboard_top()
assert ime is not None, "Enable the on-screen keyboard on the emulator"
try:
    assert visible[0].get("focused") == "true", "Input did not receive focus"
    for node in visible:
        _, y, _, end = bounds(node)
        assert y < end <= ime, f"{node.get('class')} spans {y}..{end}, keyboard starts at {ime}"
finally:
    if args.screen == "sign-in":
        # Back can close the modal. Tap the non-interactive field label instead.
        tap(visible[1])
    else:
        adb("shell", "input", "keyevent", "BACK")
restored = controls()
assert keyboard_top() is None
assert abs(bounds(restored[0])[3] - bottom) <= 1, "Keyboard left a gap below the input"
print(f"{args.screen}: bottom {bottom} -> {bounds(visible[0])[3]} (keyboard {ime}) -> {bounds(restored[0])[3]}")
