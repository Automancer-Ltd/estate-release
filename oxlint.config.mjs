import cloud from "@cloudflare/oxlint-config"

const quality = cloud.jsPlugins.find(plugin => plugin.name === "quality")
if (!quality) throw Error("Cloudflare's quality plugin is missing")

export default {
  plugins: ["typescript"],
  jsPlugins: [quality],
  options: { typeAware: true },
  rules: {
    "quality/no-chained-type-assertions": "error",
    "typescript/no-floating-promises": ["error", { ignoreVoid: false }],
    "typescript/no-misused-promises": "error",
    "typescript/no-unsafe-return": "error",
    "typescript/switch-exhaustiveness-check": ["error", { considerDefaultExhaustiveForUnions: false }]
  }
}
