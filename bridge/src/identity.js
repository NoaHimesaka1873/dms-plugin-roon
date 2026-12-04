"use strict";

// One extension per machine, named the way Loom names its own (PublicLink2::extensionId
// and displayName): the Core allows one connection per extension id, so machines
// sharing an id knock each other off, and Roon's extension list can't tell them apart.
// idPart: ASCII lowercase, anything outside [a-z0-9-] becomes one '-' per UTF-16 unit;
// then at most 32 characters, no trailing '-'.
function hostExtensionId(hostname) {
  const slug = String(hostname || "")
    .replace(/[A-Z]/g, (c) => c.toLowerCase())
    .replace(/[^a-z0-9-]/g, "-")
    .slice(0, 32)
    .replace(/-+$/, "");
  return slug ? `codes.noa.dms-roon.${slug}` : "codes.noa.dms-roon";
}

function hostDisplayName(hostname) {
  const host = String(hostname || "").trim();
  return host ? `DMS Roon (${host})` : "DMS Roon";
}

module.exports = { hostExtensionId, hostDisplayName };
