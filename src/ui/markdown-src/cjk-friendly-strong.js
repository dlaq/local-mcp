import { attention } from "micromark-core-commonmark";
import { unicodePunctuation } from "micromark-util-character";
import { classifyCharacter } from "micromark-util-classify-character";
import { codes, constants } from "micromark-util-symbol";

const CJK_CHARACTER_RE = new RegExp(
  [
    "\\p{Script_Extensions=Han}",
    "\\p{Script_Extensions=Hiragana}",
    "\\p{Script_Extensions=Katakana}",
    "\\p{Script_Extensions=Hangul}",
    "\\p{Script_Extensions=Bopomofo}",
  ].join("|"),
  "u"
);

function isCjkCharacter(code) {
  return code !== null && code >= 0 && CJK_CHARACTER_RE.test(String.fromCodePoint(code));
}

function tokenizeCjkFriendlyAttention(effects, ok, nok) {
  const configuredAttentionMarkers = this.parser.constructs.attentionMarkers.null;
  if (configuredAttentionMarkers === undefined) {
    throw new Error("micromark CommonMark attention markers are unavailable");
  }
  const attentionMarkers = configuredAttentionMarkers;
  const previous = this.previous;
  const before = classifyCharacter(previous);
  let marker = codes.eof;

  return start;

  function start(code) {
    if (code !== codes.asterisk) return nok(code);
    marker = code;
    effects.enter("attentionSequence");
    return inside(code);
  }

  function inside(code) {
    if (code === marker) {
      effects.consume(code);
      return inside;
    }

    const token = effects.exit("attentionSequence");
    const after = classifyCharacter(code);
    const markerCount = token.end.offset - token.start.offset;
    const commonMarkOpen =
      !after ||
      (after === constants.characterGroupPunctuation && Boolean(before)) ||
      attentionMarkers.includes(code);
    const commonMarkClose =
      !before ||
      (before === constants.characterGroupPunctuation && Boolean(after)) ||
      attentionMarkers.includes(previous);

    const cjkStrongOpen = markerCount >= 2 && isCjkCharacter(previous) && unicodePunctuation(code);
    const cjkStrongClose = markerCount >= 2 && unicodePunctuation(previous) && isCjkCharacter(code);

    token._open = commonMarkOpen || cjkStrongOpen;
    token._close = commonMarkClose || cjkStrongClose;
    return ok(code);
  }
}

const cjkFriendlyAttention = {
  name: "cjkFriendlyAttention",
  resolveAll: attention.resolveAll,
  tokenize: tokenizeCjkFriendlyAttention,
};

const cjkFriendlyStrongExtension = {
  text: { [codes.asterisk]: cjkFriendlyAttention },
};

export function cjkFriendlyStrong() {
  return cjkFriendlyStrongExtension;
}
