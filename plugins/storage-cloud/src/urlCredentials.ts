const keyPattern=/^(?:token|api-?key|access-?key|key|auth(?:orization)?|secret|sig(?:nature)?|policy|password|passwd|credential(?:s)?|cookie|key-?pair-?id|awsaccesskeyid|googleaccessid|(?:access|refresh|id|oauth|auth|private|session|security|client)-(?:token|secret|key)|x-(?:amz|goog)-.+)$/i;
const tokenPattern=/(?:hf_|ghp_|github_pat_)[a-z0-9_-]{6,}/i;

export function includesCredentials(url:URL):boolean{
  if([...url.searchParams.keys()].some(key=>keyPattern.test(key.replaceAll('_','-'))))return true;
  try{return tokenPattern.test(decodeURIComponent(url.href));}
  catch{return tokenPattern.test(url.href);}
}
