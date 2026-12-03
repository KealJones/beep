#!/usr/bin/env -S node --experimental-strip-types
// Beep command line: the chat, on the web chat's own turn code, and the evals.

const usage = `Usage: beep <command>

Commands:
  help    Show this message
  chat    Chat in the terminal (beep chat --help)
  eval    Run the evals: recall, estimate, run or rejudge (see evals/README.md)`;

const command = process.argv[2] ?? "help";

switch (command) {
  case "help":
    console.log(usage);
    break;
  case "chat": {
    const { chat } = await import("./chat.ts");
    process.exitCode = await chat(process.argv.slice(3));
    break;
  }
  case "eval": {
    const { main } = await import("@beep/evals/cli");
    process.exitCode = await main(process.argv.slice(3));
    break;
  }
  default:
    console.error(`Unknown command: ${command}\n\n${usage}`);
    process.exitCode = 1;
}
