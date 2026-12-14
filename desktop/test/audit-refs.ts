import {renderedEvidence} from "./fixtures/rendered-evidence";

// Private pipe between the verified offline scorer and the same parser as desktop. No file paths or raw text in logs.
try {
  let input="";
  process.stdin.setEncoding("utf8");
  for await(const chunk of process.stdin)input+=chunk;
  const rows: Array<[string,string[]]>=JSON.parse(input);
  const results=rows.map(([text,refs])=>renderedEvidence(text,refs));
  process.stdout.write(JSON.stringify(results));
} catch {
  console.error("Reference replay failed");
  process.exitCode=1;
}
