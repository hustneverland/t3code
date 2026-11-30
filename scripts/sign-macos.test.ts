import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { SignOptions } from "@electron/osx-sign";

const signMock = vi.fn<(options: SignOptions) => Promise<void>>(async () => {});

vi.mock("@electron/osx-sign", () => ({
  sign: signMock,
}));

const { default: sign } = await import("./sign-macos.ts");

const ORIGINAL_IDENTITY = process.env.T3CODE_PERSONAL_MAC_SIGN_IDENTITY;
const ORIGINAL_KEYCHAIN = process.env.T3CODE_PERSONAL_MAC_SIGN_KEYCHAIN;

afterEach(() => {
  signMock.mockClear();
  if (ORIGINAL_IDENTITY === undefined) {
    delete process.env.T3CODE_PERSONAL_MAC_SIGN_IDENTITY;
  } else {
    process.env.T3CODE_PERSONAL_MAC_SIGN_IDENTITY = ORIGINAL_IDENTITY;
  }
  if (ORIGINAL_KEYCHAIN === undefined) {
    delete process.env.T3CODE_PERSONAL_MAC_SIGN_KEYCHAIN;
  } else {
    process.env.T3CODE_PERSONAL_MAC_SIGN_KEYCHAIN = ORIGINAL_KEYCHAIN;
  }
});

describe("sign-macos", () => {
  it("applies personal self-signed identity and disables TSA when electron-builder passes ad hoc identity", async () => {
    process.env.T3CODE_PERSONAL_MAC_SIGN_IDENTITY = "F588E81F19CD50359144E24C50728EA2CE0EBCA4";
    process.env.T3CODE_PERSONAL_MAC_SIGN_KEYCHAIN = "/tmp/xingye.keychain-db";

    await sign({
      app: "/tmp/星野.app",
      identity: "-",
      optionsForFile: () => ({ entitlements: "/tmp/entitlements.plist", hardenedRuntime: true }),
    });

    expect(signMock).toHaveBeenCalledTimes(1);
    const passed = signMock.mock.calls[0]![0];
    expect(passed.identity).toBe("F588E81F19CD50359144E24C50728EA2CE0EBCA4");
    expect(passed.keychain).toBe("/tmp/xingye.keychain-db");
    expect(passed.identityValidation).toBe(false);
    expect(passed.batchCodesignCalls).toBe(true);
    expect(passed.optionsForFile?.("/tmp/星野.app", { platform: "darwin" })).toEqual({
      entitlements: "/tmp/entitlements.plist",
      hardenedRuntime: false,
      timestamp: "none",
    });
  });

  it("leaves non-ad-hoc signing options untouched even if personal identity env is set", async () => {
    process.env.T3CODE_PERSONAL_MAC_SIGN_IDENTITY = "F588E81F19CD50359144E24C50728EA2CE0EBCA4";

    await sign({
      app: "/tmp/T3 Code.app",
      identity: "Developer ID Application: Example (TEAM123456)",
    });

    expect(signMock).toHaveBeenCalledTimes(1);
    expect(signMock.mock.calls[0]![0]).toEqual({
      app: "/tmp/T3 Code.app",
      identity: "Developer ID Application: Example (TEAM123456)",
      batchCodesignCalls: true,
    });
  });
});
