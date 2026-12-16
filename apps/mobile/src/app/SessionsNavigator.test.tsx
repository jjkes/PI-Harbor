import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { act } from "react";
import { create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTranslator } from "./i18n";
import { SessionsNavigator } from "./SessionsNavigator";
import { themeFor } from "./theme";
import { homeModel } from "../features/hosts/home-model";
import type { HostsController } from "../features/hosts/use-hosts";

type NavigationStub = {
  navigate: (name: string, params?: unknown) => void;
  goBack: () => void;
  replace: (name: string, params?: unknown) => void;
};
type ScreenProps = {
  name: string;
  children?: (context: { navigation: NavigationStub; route: { params: unknown } }) => ReactNode;
};

vi.mock("@react-navigation/native-stack", () => ({
  createNativeStackNavigator: () => ({
    Navigator: ({ children }: { children?: ReactNode }) => {
      const screens = Children.toArray(children).filter((child): child is ReactElement<ScreenProps> =>
        isValidElement(child) && typeof (child.props as { name?: unknown }).name === "string");
      const home = screens.find((child) => child.props.name === "home");
      const navigation: NavigationStub = { navigate: () => {}, goBack: () => {}, replace: () => {} };
      return home?.props.children?.({ navigation, route: { params: undefined } }) ?? null;
    },
    Screen: () => null,
  }),
}));
vi.mock("react-native", () => ({
  View: "View", Text: "Text", Switch: "Switch", Pressable: "Pressable", TextInput: "TextInput",
  ScrollView: "ScrollView", FlatList: "FlatList", ActivityIndicator: "ActivityIndicator", Modal: "Modal", Image: "Image",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
  Alert: { alert: vi.fn() }, Keyboard: { dismiss: vi.fn() }, NativeModules: {},
  PanResponder: { create: () => ({ panHandlers: {} }) },
  Linking: { openURL: vi.fn(async () => {}) },
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("react-native-svg", () => ({
  Svg: "Svg", Path: "Path", Circle: "Circle", Rect: "Rect", Line: "Line", Polyline: "Polyline", Polygon: "Polygon",
}));
vi.mock("@react-navigation/native", () => ({ useFocusEffect: () => {} }));

const t = createTranslator("en");
const base = { theme: themeFor("light"), t };
let screen: ReactTestRenderer;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
afterEach(async () => {
  await act(() => screen?.unmount());
  vi.unstubAllGlobals();
});
function content() {
  return screen.root.findAll(node => String(node.type) === "Text")
    .map(node => node.children.join("")).join(" ");
}
function control(label: string) {
  return screen.root.findAll(node => typeof node.type === "string" && node.props.accessibilityLabel === label).at(-1);
}
async function press(label: string) {
  const button = control(label);
  expect(button, label).toBeDefined();
  await act(async () => { await button?.props.onPress(); });
}

it("opens on the sessions view and toggles to the task view from the top-left control", async () => {
  const hosts: HostsController = {
    hosts: [],
    model: homeModel([]),
    refresh: vi.fn(async () => {}),
    link: vi.fn(() => null),
  };
  await act(async () => {
    screen = create(<SessionsNavigator {...base} hosts={hosts} sharingEnabled={false} onOpenSettings={vi.fn()} />);
  });

  // Default: sessions home, not the all-Hosts task tree.
  expect(content()).toContain(t("mobile.sharingOff"));
  expect(content()).not.toContain(t("mobile.taskView.title"));
  expect(control(t("mobile.taskView.title"))).toBeDefined();

  await press(t("mobile.taskView.title"));
  expect(content()).toContain(t("mobile.taskView.title"));
  expect(content()).toContain(t("mobile.hosts.none"));
  expect(content()).not.toContain(t("mobile.sharingOff"));
  expect(control(t("mobile.nav.sessions"))).toBeDefined();

  await press(t("mobile.nav.sessions"));
  expect(content()).toContain(t("mobile.sharingOff"));
  expect(content()).not.toContain(t("mobile.taskView.title"));
});
