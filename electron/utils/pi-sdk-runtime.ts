import { join } from "path";

import { getHppDataDir } from "./hpp-data-dir";

export const PI_SDK_PACKAGE = "@earendil-works/pi-coding-agent";

export const getPiSDKUserRuntimeRoot = () =>
  join(getHppDataDir(), "pi-sdk-runtime");

export const getPiSDKPackageJsonPath = (packageRoot: string) =>
  join(packageRoot, "node_modules", "@earendil-works", "pi-coding-agent", "package.json");

export const getPiSDKPackageRoot = (packageRoot: string) =>
  join(packageRoot, "node_modules", "@earendil-works", "pi-coding-agent");
