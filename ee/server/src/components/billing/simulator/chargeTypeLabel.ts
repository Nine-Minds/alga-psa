import type { TFunction } from "i18next";

/** Display label for a simulated line's `charge_type`. The stored value stays as it is. */
export function chargeTypeLabel(chargeType: string, t: TFunction): string {
  switch (chargeType) {
    case "fixed":
      return t("contractSimulator.invoiceDetail.chargeTypes.fixed", { defaultValue: "Fixed charge" });
    case "time":
    case "hourly":
      return t("contractSimulator.invoiceDetail.chargeTypes.hourly", { defaultValue: "Hourly charge" });
    case "usage":
      return t("contractSimulator.invoiceDetail.chargeTypes.usage", { defaultValue: "Usage charge" });
    case "bucket":
      return t("contractSimulator.invoiceDetail.chargeTypes.bucket", { defaultValue: "Bucket" });
    case "bucket_overage":
      return t("contractSimulator.invoiceDetail.chargeTypes.bucketOverage", { defaultValue: "Overage charge" });
    case "product":
      return t("contractSimulator.invoiceDetail.chargeTypes.product", { defaultValue: "Product charge" });
    case "license":
      return t("contractSimulator.invoiceDetail.chargeTypes.license", { defaultValue: "License charge" });
    case "prepaid_block":
      return t("contractSimulator.invoiceDetail.chargeTypes.prepaidBlock", { defaultValue: "Prepaid block" });
    case "block_draw":
      return t("contractSimulator.invoiceDetail.chargeTypes.blockDraw", { defaultValue: "Block draw" });
    case "one_time":
      return t("contractSimulator.invoiceDetail.chargeTypes.oneTime", { defaultValue: "One time" });
    case "discount":
      return t("contractSimulator.invoiceDetail.chargeTypes.discount", { defaultValue: "Discount" });
    case "adjustment":
      return t("contractSimulator.invoiceDetail.chargeTypes.adjustment", { defaultValue: "Adjustment" });
    default:
      return `${chargeType.charAt(0).toUpperCase()}${chargeType.slice(1).replaceAll("_", " ")}`;
  }
}
