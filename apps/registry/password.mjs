import { hashPassword } from "./server.mjs";

if (process.argv.length > 2) throw new Error("Pass the password on standard input, not as a command argument");
const chunks = [];
let size = 0;
for await (const chunk of process.stdin) {
  size += chunk.length;
  if (size > 1024) throw new Error("Password input is too long");
  chunks.push(chunk);
}
const password = Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
if (!password) throw new Error("Pass the password on standard input");
console.log(await hashPassword(password));
