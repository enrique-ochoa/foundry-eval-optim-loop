import { AzureCliCredential, AzureDeveloperCliCredential, ChainedTokenCredential } from "@azure/identity";

// Local demo: use the signed-in az / azd identity. No secrets are stored in the repo.
const credential = new ChainedTokenCredential(new AzureCliCredential(), new AzureDeveloperCliCredential());

export const SCOPES = {
  foundry: "https://ai.azure.com/.default",
  logAnalytics: "https://api.loganalytics.io/.default",
  arm: "https://management.azure.com/.default",
};

export async function getToken(scope: string): Promise<string> {
  const t = await credential.getToken(scope);
  if (!t) throw new Error(`Unable to acquire token for ${scope}. Run 'az login'.`);
  return t.token;
}
