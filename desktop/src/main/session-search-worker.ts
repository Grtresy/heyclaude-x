import { parentPort, workerData } from "node:worker_threads";
import { searchRows } from "./session-search";

parentPort!.postMessage(searchRows(workerData));
