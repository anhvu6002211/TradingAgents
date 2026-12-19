import { readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const home = join(homedir(), ".tauric", "tradingagents");

// 1. credentials.json: move the ViLao key to the "model" field, bound to the ViLao endpoint.
const credFile = join(home, "credentials.json");
const creds = JSON.parse(readFileSync(credFile, "utf8"));
const key = creds.anthropic; // the key the user pasted on the localhost page
if (!key) {
  console.log("NO KEY FOUND");
  process.exit(1);
}
delete creds.anthropic;
creds.model = key;
creds.modelEndpoint = "https://api.vilao.ai/v1";
writeFileSync(credFile, JSON.stringify(creds, null, 2), { mode: 0o600 });

// 2. config.json: model as "provider/model" string + the ViLao base URL.
const configFile = join(home, "config.json");
const config = JSON.parse(readFileSync(configFile, "utf8"));
config.model = "openai-compatible/opus-5.5";
config.providers = { "openai-compatible": { baseURL: "https://api.vilao.ai/v1" } };
writeFileSync(configFile, JSON.stringify(config, null, 2));

console.log("done: key moved to 'model' bound to ViLao endpoint; config.model =", config.model);
