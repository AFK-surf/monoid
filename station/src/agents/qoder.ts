// The updater and the built-in ACP profiles must start the same executable.
export const QODER = {
  qoder: { name: "Qoder", command: "qodercli", pkg: "@qoder-ai/qodercli" },
  qodercn: { name: "Qoder CN", command: "qoderclicn", pkg: "@qodercn-ai/qoderclicn" },
} as const;
export const isQoder = (kind: string): kind is keyof typeof QODER => Object.hasOwn(QODER, kind);
