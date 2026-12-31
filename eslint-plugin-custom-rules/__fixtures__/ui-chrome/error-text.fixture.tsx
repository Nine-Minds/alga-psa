// Ten hand-styled error texts, one per line.
export function ErrorTexts({ t, errors, error, formError, invalid, rows, tone }) {
  if (formError) return <p className="text-red-600">{formError}</p>;
  return (
    <>
      {errors.name && <p className="mt-1 text-sm text-red-500">{errors.name}</p>}
      {invalid ? <span className="text-destructive">{t('date.tooEarly')}</span> : null}
      <div role="alert" className="text-[rgb(var(--color-destructive))]">{t('save.failed')}</div>
      <small id="name-error" className="text-error">{t('name.taken')}</small>
      <p className={`text-xs ${tone} dark:text-red-400`}>{t('validation.required')}</p>
      <p className="text-destructive/80">Error while loading</p>
      <ul className="list-disc text-rose-700">{rows.map((row) => <li key={row.id}>{row.errorMessage}</li>)}</ul>
      {errors.length > 0 && errors.map((text) => <li key={text} className="text-danger">{text}</li>)}
      {error && <div><span className="text-red-600">{error}</span></div>}
    </>
  );
}
