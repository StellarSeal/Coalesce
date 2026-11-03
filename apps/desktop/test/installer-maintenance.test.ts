import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("maintenance refreshes every component and checks sidecar locks before copying", () => {
  const nsis = readFileSync(new URL("../src-tauri/installer/coalesce.nsi", import.meta.url), "utf8");
  const install = nsis.slice(nsis.indexOf("Section Install"), nsis.indexOf("Function .onInstSuccess"));
  expect(install).toContain("SetOverwrite on");
  for (const exe of ["coalesce-daemon.exe", "coalesce-mcp.exe"]) {
    const check = install.indexOf(`CheckIfAppIsRunning "$INSTDIR\\${exe}"`);
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(install.indexOf('; Copy main executable'));
  }
  const wix = readFileSync(new URL("../src-tauri/installer/coalesce.wxs", import.meta.url), "utf8");
  expect(wix).toContain('Id="REINSTALLMODE" Value="amus"');
  expect(wix).toContain('Id="REINSTALL" Value="ALL"');
  expect(wix).toContain('Installed AND NOT REMOVE');
});
