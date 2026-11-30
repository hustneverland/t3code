import { sign as signApplication, type SignOptions } from "@electron/osx-sign";

export default async function sign(options: SignOptions): Promise<void> {
  const personalIdentity = process.env.T3CODE_PERSONAL_MAC_SIGN_IDENTITY?.trim();
  if (personalIdentity && options.identity === "-") {
    const personalKeychain = process.env.T3CODE_PERSONAL_MAC_SIGN_KEYCHAIN?.trim();
    const baseOptionsForFile = options.optionsForFile;
    await signApplication({
      ...options,
      identity: personalIdentity,
      ...(personalKeychain ? { keychain: personalKeychain } : {}),
      // Self-signed personal certificates are not Apple-trusted and cannot use Apple's TSA.
      identityValidation: false,
      batchCodesignCalls: true,
      optionsForFile: (filePath, context) => ({
        ...baseOptionsForFile?.(filePath, context),
        hardenedRuntime: false,
        timestamp: "none",
      }),
    });
    return;
  }

  await signApplication({ ...options, batchCodesignCalls: true });
}
