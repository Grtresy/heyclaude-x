import {tmpdir} from "node:os";

/** Keep Linux test projects outside the excluded /tmp ancestor. Never relax application scope checks. */
export function projectTemp(temp=tmpdir(),platform=process.platform,runner=process.env.RUNNER_TEMP){
  return platform==="linux" && /^\/tmp(?:\/|$)/.test(temp) ? runner||process.cwd() : temp;
}
