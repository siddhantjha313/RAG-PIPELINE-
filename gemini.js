try { process.loadEnvFile(); } catch {}
const { ChatGoogleGenerativeAI } = require("@langchain/google-genai");

async function main() {
  if (!process.env.GOOGLE_API_KEY) {
    console.error("GOOGLE_API_KEY is not set.");
    process.exit(1);
  }
  const model = new ChatGoogleGenerativeAI({ model: "gemini-3.5-flash-lite", maxOutputTokens: 50 });
  await model.invoke("Reply with the word OK.");
  console.log("successfully connected");
}

main().catch((err) => {
  console.error("Connection failed:", err.message);
  process.exit(1);
});
