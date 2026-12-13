import { Browser } from "@wailsio/runtime";

/** Official QQ community group for troubleshooting, environment help, and feedback. */
export const QQ_GROUP_URL = "https://qm.qq.com/q/If8WSGMy4w";

export function openQQGroup(): void {
  void Browser.OpenURL(QQ_GROUP_URL).catch(() => window.open(QQ_GROUP_URL, "_blank", "noopener,noreferrer"));
}
