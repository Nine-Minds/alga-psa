import { createRatchetRule } from "./ui-chrome-ratchet.js";
import { classVisitors } from "./ui-list-spacing.js";
import { isInOverlay } from "./ui-settings-group.js";

// The page selects itself: whoever renders the frame, the heading row or the board of a record page
// follows the record page rules.
const RECORD_PAGE = /<(?:RecordPage|RecordHeading|BentoBoard)[\s>]/;

export const isJudgedByRecordRule = (context, node) => RECORD_PAGE.test(context.sourceCode.text) && !isInOverlay(context, node);

export default createRatchetRule({
  name: "ui-record-spacing",
  description: "Disallow new raw spacing and control heights on record pages",
  pattern: "Raw spacing or control height class on a record page",
  sharedControl: "a named step (docs/ui/design_guidelines.md#sizes-and-spacing), or no class where the board or the tile gives the distance",
  visitors: (context, add) => classVisitors(context, add, (node) => isJudgedByRecordRule(context, node)),
});
