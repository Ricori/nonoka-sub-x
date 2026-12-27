import { openQQGroup, QQ_GROUP_URL } from "../app/community.ts";
import { quotaHintParts } from "./quotaHint.ts";
import "./QuotaHint.css";

/** 云端次数不足时怎么要更多；「加群」可点。 */
export function QuotaHint({ lead = "" }: { lead?: string }) {
  const [before, link, after] = quotaHintParts;
  return (
    <p className="quota-hint">
      {lead}{before}<a href={QQ_GROUP_URL} onClick={(event) => { event.preventDefault(); openQQGroup(); }}>{link}</a>{after}
    </p>
  );
}
