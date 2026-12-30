export function canonicalModelRole(role: string): string {
  if (role === 'unet') return 'transformer';
  if (role === 'llm_adapter') return 'text_conditioner';
  return role;
}

export function manifestModelRole(asset: {role:string;componentRole?:string}): string {
  return canonicalModelRole(asset.componentRole ?? asset.role);
}

export function normalizeModelRoles<T>(entries: Record<string,T>): Record<string,T> {
  const roles = new Map<string,T>();
  for (const [input,value] of Object.entries(entries)) {
    const role = canonicalModelRole(input);
    if (roles.has(role)) throw new Error('模型组件角色重复 · '+role);
    roles.set(role,value);
  }
  return Object.fromEntries(roles);
}

export function modelRoleValue<T>(entries: Record<string,T> | undefined, role: string): T | undefined {
  if (!entries) return undefined;
  return entries[role] ?? Object.entries(entries).find(([key]) => canonicalModelRole(key) === role)?.[1];
}
