/*
 * The app entry (android app design §3.2). `react-native-get-random-values`
 * installs `crypto.getRandomValues` before anything else loads: the noble
 * crypto port reads it for every random byte, and importing it later would
 * leave the first caller without a source of randomness.
 */
import "react-native-get-random-values";

import { AppRegistry } from "react-native";

import { name as appName } from "./app.json";
import { App } from "./src/app/App";

AppRegistry.registerComponent(appName, () => App);
