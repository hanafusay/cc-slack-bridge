export async function prepareMacCredentials(policy) {
  const hosts = policy.credentialHosts;
  if (!hosts) return {};
  const environment = {};
  for (const [name, destinations] of Object.entries(hosts)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name) || !Array.isArray(destinations) || destinations.length === 0
      || destinations.some(host => typeof host !== 'string' || !/^[a-z0-9.*-]+$/.test(host) || host === '*')) {
      throw new Error('Mac credentials require explicit names and authentication hosts');
    }
    if (process.env[name]) environment[name] = process.env[name];
  }
  for (const name of Object.keys(hosts)) {
    if (!environment[name]) throw new Error(`Required masked credential unavailable: ${name}`);
  }
  return environment;
}
