/**
 * The contract between the reports hub and a report that also has a screen of its own.
 *
 * A report in the hub is mounted inside the hub's own frame: the frame carries the title, the window
 * control, Print and Export CSV. So when `hostedRange` is passed the report drops its own heading and
 * its own from/to controls and reports on the window it was handed — one range control on screen, the
 * one in the URL. Standalone (the prop absent) nothing changes: the report keeps its heading, its own
 * pickers and its own buttons, so the existing screens keep working exactly as they did.
 *
 * Hosted is "the prop was passed", not "the prop has a value", so a hosted report with an open-ended
 * window still knows the hub owns the control.
 */

/** An inclusive window of calendar days (`YYYY-MM-DD`); an empty bound means open-ended. */
export interface HostedReportWindow {
  timeZone?: string;
  from: string;
  to: string;
}

export interface HostedReportProps {
  /** Set by the reports hub, which then owns the window, the heading and the export buttons. */
  hostedRange?: HostedReportWindow;
}
