import { decodeString } from "micromark-util-decode-string";

function isWindowsPath(raw) {
  return (
    raw.includes("\\") &&
    !/^[a-z][a-z\d+.-]+:/iu.test(raw) &&
    (!raw.includes("/") || /\\[\p{L}\p{N}]/u.test(raw))
  );
}

function exitDestination(token) {
  const parsed = this.resume();
  const raw = this.sliceSerialize(token);
  const node = this.stack.at(-1);
  if (node) {
    node.url = isWindowsPath(raw) ? decodeString(raw.replaceAll("\\", "\\\\")) : parsed;
  }
}

export function windowsPathDestinations() {
  return {
    exit: {
      resourceDestinationString: exitDestination,
      definitionDestinationString: exitDestination,
    },
  };
}
