import { ModelReviews } from '../../src/runtime/modelReview.js';
import type { jobFixture } from './jobFixture.js';

export async function trustedJob(job: ReturnType<typeof jobFixture>) {
  const gate = new ModelReviews(job.root,job.store,async (_root, data) => {
    const confirmed = 'decision' in data;
    return {
      schema_version:1 as const, family:'moss_image',variant:'base',artifact_kind:'full_pipeline_dir',
      completeness:'complete',compatibility_tier:'shared_adapter',confirmed,artifactSha256:'a'.repeat(64),
      train_gate:confirmed ? 'allow_auto' : 'require_manual_confirmation',can_train:confirmed,
      proves_training_pass:false as const,missing_components:[],structural_constraints:[],reason_codes:[],
      evidence:{filename_used_for_decision:false as const,layout_variant:'fixture',layers:42,weight_files:1,
        indexed_shards:0,tensor_count:1,payload_bytes:4},
    };
  });
  const signal = new AbortController().signal;
  const item=await gate.inspect({modelPackId:'moss_image', assets:{repo:job.root}},signal);
  const {proofId}=await gate.confirm({inspectionId:item.inspectionId,artifactSha256:item.report.artifactSha256,
    accepted:true,source:'test fixture',variant:'base',derivative:'original'},signal);
  Object.assign(job.services,{reviews:gate});
  return proofId;
}
