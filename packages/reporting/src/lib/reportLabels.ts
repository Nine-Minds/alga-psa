type Translate = (key: string, options?: Record<string, unknown>) => string;

/** Only translate system labels. A customer can also name a service "No service". */
export function reportBucketLabel(bucket: { label: string; labelKey?: string }, t: Translate) {
  return bucket.labelKey ? t(bucket.labelKey, { defaultValue: bucket.label }) : bucket.label;
}

export function reportPersonName(row: { name: string; nameKey?: string }, t: Translate) {
  return row.nameKey ? t(row.nameKey, { defaultValue: row.name }) : row.name;
}
