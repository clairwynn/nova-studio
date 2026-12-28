// Source-compatible names for the workbench, also used by the storage plugin.
export {
  MANIFEST_REDACTION_PLACEHOLDER,assertManifestNoSecrets,buildAndSerializeRunManifest,
  isSafeArtifactPathForRecord,readTrainingSecrets,redactManifestConfig,redactManifestText,serializeDelivery,
  type SecretInputList,type RunManifestArtifactEntry,type RunManifestV2,type RunManifestV3,type BuildRunManifestInput,
} from '@stelaxis/plugin-sdk';
