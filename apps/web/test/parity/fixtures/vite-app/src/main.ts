import { nanoid } from "nanoid";
import { sum } from "./sum.ts";
import "./style.css";

const app = document.querySelector<HTMLDivElement>("#app")!;
app.textContent = `1 + 2 = ${sum(1, 2)} (${nanoid(6).length} chars of id)`;
if (import.meta.env.DEV) console.log("dev mode");
