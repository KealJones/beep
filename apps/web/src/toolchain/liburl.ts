// The URL of workerlib.ts as Vite builds it, for node's Worker to import. Only the page loads this file.
import lib from "./workerlib.ts?worker&url";

export default new URL(lib, location.href).href;
