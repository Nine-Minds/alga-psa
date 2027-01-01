// Three raw labels.
export function RawLabels({ t }) {
  return (
    <>
      <label htmlFor="name">{t('name')}</label>
      <label><input type="checkbox" /> {t('active')}</label>
      <label className="block text-sm">{t('client')}</label>
    </>
  );
}
