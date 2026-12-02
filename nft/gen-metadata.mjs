// Metadata generator for RPO Plot/Land NFTs (x/rponft, Cosmos L1).
//
// A token's on-chain URI is:
//   <base_uri><class-id>-<token-id>.json
// e.g. https://javi77777.github.io/rpo-mining/nft/plot-crop-1.json
//
// Usage:
//   node gen-metadata.mjs <class-id> <token-id> [origin] [ref]
//     origin: "purchase" (default) or "retroactive"
//     ref:    optional provenance ref (retroactive mints only)
//   Writes nft/<class-id>-<token-id>.json next to this script.
//
//   node gen-metadata.mjs --known
//     Regenerates the JSON for every token known to exist on the testnet.
//
// The class table mirrors the on-chain params (x/rponft): plot 1,000 RPO,
// land small 20,250 / medium 101,250 / large 405,000 / prime 2,025,000 /
// district 10,125,000 RPO. Fee is 3% of the price, included in the price.
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const BASE_URI = "https://javi77777.github.io/rpo-mining/nft/";

export const CLASSES = {
  "plot-crop": {
    name: "REPO Crop Plot",
    description:
      "A farm crop plot in REPO City. Owns 5 garden beds. Minted on the RPO L1 chain (Cosmos).",
    type: "Plot",
    variant: "crop",
    priceRpo: 1000,
  },
  "plot-livestock": {
    name: "REPO Livestock Plot",
    description:
      "A farm livestock plot in REPO City. Raises animals. Minted on the RPO L1 chain (Cosmos).",
    type: "Plot",
    variant: "livestock",
    priceRpo: 1000,
  },
  "plot-metal": {
    name: "REPO Metal Plot",
    description:
      "A farm metal plot in REPO City. Holds pickaxes. Minted on the RPO L1 chain (Cosmos).",
    type: "Plot",
    variant: "metal",
    priceRpo: 1000,
  },
  "land-small": {
    name: "REPO Small Land",
    description:
      "Small city land in REPO City. Minted on the RPO L1 chain (Cosmos).",
    type: "Land",
    variant: "small",
    priceRpo: 20250,
  },
  "land-medium": {
    name: "REPO Medium Land",
    description:
      "Medium city land in REPO City. Minted on the RPO L1 chain (Cosmos).",
    type: "Land",
    variant: "medium",
    priceRpo: 101250,
  },
  "land-large": {
    name: "REPO Large Land",
    description:
      "Large city land in REPO City. Minted on the RPO L1 chain (Cosmos).",
    type: "Land",
    variant: "large",
    priceRpo: 405000,
  },
  "land-prime": {
    name: "REPO Prime Land",
    description:
      "Prime city land in REPO City. Minted on the RPO L1 chain (Cosmos).",
    type: "Land",
    variant: "prime",
    priceRpo: 2025000,
  },
  "land-district": {
    name: "REPO District Land",
    description:
      "District city land in REPO City. Minted on the RPO L1 chain (Cosmos).",
    type: "Land",
    variant: "district",
    priceRpo: 10125000,
  },
};

// Tokens known to exist on the testnet (class, token id, origin, ref).
export const KNOWN_TOKENS = [
  ["plot-crop", "1", "purchase", ""],
  ["land-small", "1", "purchase", ""],
  ["plot-livestock", "1", "retroactive", "armada-test-001"],
  ["plot-metal", "1", "purchase", ""],
];

export function buildMetadata(classId, tokenId, origin = "purchase", ref = "") {
  const cls = CLASSES[classId];
  if (!cls) throw new Error(`unknown class ${classId}`);
  if (!/^\d+$/.test(tokenId)) throw new Error(`bad token id ${tokenId}`);
  if (origin !== "purchase" && origin !== "retroactive") {
    throw new Error(`bad origin ${origin}`);
  }
  const feeRpo = (cls.priceRpo * 3) / 100; // 3% fee, included in the price
  const attrs = [
    { trait_type: "Class", value: classId },
    { trait_type: "Type", value: cls.type },
    { trait_type: "Variant", value: cls.variant },
    { trait_type: "Price (RPO)", value: cls.priceRpo },
    { trait_type: "Fee (RPO)", value: feeRpo },
    { trait_type: "Origin", value: origin },
  ];
  if (ref) attrs.push({ trait_type: "Ref", value: ref });
  return {
    name: `${cls.name} #${tokenId}`,
    description: cls.description,
    image: `${BASE_URI}img/${classId}.svg`,
    attributes: attrs,
  };
}

export function writeMetadata(classId, tokenId, origin = "purchase", ref = "") {
  const dir = dirname(fileURLToPath(import.meta.url));
  const file = join(dir, `${classId}-${tokenId}.json`);
  writeFileSync(file, JSON.stringify(buildMetadata(classId, tokenId, origin, ref), null, 2) + "\n");
  return file;
}

const args = process.argv.slice(2);
if (args.length > 0 && import.meta.url === `file://${process.argv[1]}`) {
  if (args[0] === "--known") {
    for (const [c, id, origin, ref] of KNOWN_TOKENS) {
      console.log(writeMetadata(c, id, origin, ref));
    }
  } else {
    const [classId, tokenId, origin = "purchase", ref = ""] = args;
    console.log(writeMetadata(classId, tokenId, origin, ref));
  }
}
