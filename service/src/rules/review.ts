// Public, stable rule anchors shared by the policy page and reviewer evidence.
export const RELEASE_RULES = {
  'release-source-v1': 'The public Git repository must advertise the registered version tag with its recorded tag object and exact commit.',
  'release-manifest-v1': 'The tomato.toml in the seed folder must identify the registered seed and version and pass the manifest checks.',
  'release-tree-v1': 'The seed folder must contain regular files and folders with safe, unambiguous paths.',
  'release-key-scan-v1': 'The verifier rejects a release if it finds a private-key block in the source files it reads.',
  'release-pin-v1': 'A recorded release keeps its original commit, tree, and any recorded content hash.',
} as const;

export type ReleaseRule = keyof typeof RELEASE_RULES;
