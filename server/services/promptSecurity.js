const BEGIN_UNTRUSTED = "<<<BEGIN UNTRUSTED REPOSITORY CONTENT>>>";
const END_UNTRUSTED = "<<<END UNTRUSTED REPOSITORY CONTENT>>>";

function stripTrustMarkers(text) {
  if (typeof text !== "string") return text;
  return text.replace(
    /<<<\s*(?:BEGIN|END)\s+UNTRUSTED\s+REPOSITORY\s+CONTENT\s*>>>|\[\s*(?:BEGIN|END)\s+UNTRUSTED\s+REPOSITORY\s+CONTENT\s*\]/gi,
    ""
  );
}

function wrapUntrustedContent(text) {
  const safeText = stripTrustMarkers(typeof text === "string" ? text : String(text ?? ""));
  return `${BEGIN_UNTRUSTED}\n${safeText}\n${END_UNTRUSTED}`;
}

module.exports = { BEGIN_UNTRUSTED, END_UNTRUSTED, stripTrustMarkers, wrapUntrustedContent };
