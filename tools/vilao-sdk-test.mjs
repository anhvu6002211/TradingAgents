import { readFileSync } from "node:fs";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { streamText } from "ai";

const creds = JSON.parse(
  readFileSync(process.env.USERPROFILE + "/.tauric/tradingagents/credentials.json", "utf8"),
);
const id = readFileSync(new URL("./vilao-model-id.txt", import.meta.url), "utf8").trim();

const provider = createOpenAICompatible({
  name: "model",
  baseURL: "https://api.vilao.ai/v1",
  includeUsage: true,
  apiKey: creds.model,
});
try {
  const result = streamText({
    model: provider.chatModel(id),
    prompt: "Say OK.",
    maxOutputTokens: 20,
  });
  for await (const part of result.fullStream) {
    if (part.type === "text-delta") process.stdout.write(part.text);
    if (part.type === "error") console.log("\nSTREAM ERROR:", JSON.stringify(part.error).slice(0, 400));
  }
  console.log("\nDONE");
} catch (error) {
  console.log("THROWN:", String(error).slice(0, 500));
}
