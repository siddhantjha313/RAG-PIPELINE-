try { process.loadEnvFile(); } catch {}
const readline = require("node:readline/promises");
const { ChatGoogleGenerativeAI } = require("@langchain/google-genai");
const { HumanMessage, AIMessage, SystemMessage } = require("@langchain/core/messages");

async function main() {
  if (!process.env.GOOGLE_API_KEY) {
    console.error("GOOGLE_API_KEY is not set (add it to .env).");
    process.exit(1);
  }

  const model = new ChatGoogleGenerativeAI({ model: "gemini-3.5-flash-lite" });
  const history = [new SystemMessage("You are a helpful, concise assistant.")];

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log('Chat with Gemini. Type "exit" to quit.\n');

  while (true) {
    let input;
    try {
      input = (await rl.question("You: ")).trim();
    } catch {
      break; // input closed
    }
    if (!input) continue;
    if (input.toLowerCase() === "exit") break;

    history.push(new HumanMessage(input));
    try {
      process.stdout.write("Gemini: ");
      let reply = "";
      for await (const chunk of await model.stream(history)) {
        const text = typeof chunk.content === "string" ? chunk.content : "";
        process.stdout.write(text);
        reply += text;
      }
      process.stdout.write("\n\n");
      history.push(new AIMessage(reply));
    } catch (err) {
      history.pop();
      console.error("\nError:", err.message, "\n");
    }
  }
  rl.close();
}

main();
