class NodeHelixAuthError extends Error {}

export function validateNodeHelixKey(value: string): string {
  if (!/^[\x21-\x7e]+$/.test(value)) {
    throw new NodeHelixAuthError('Invalid NodeHelix API key.');
  }
  return value;
}

/** Read the NodeHelix API key from the environment; Multi stores no NodeHelix credentials. */
export function readNodeHelixKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const configured = env.NODEHELIX_API_KEY;
  if (configured === undefined) {
    return undefined;
  }
  return validateNodeHelixKey(configured);
}
