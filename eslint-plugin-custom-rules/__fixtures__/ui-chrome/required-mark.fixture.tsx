// Four typed required marks.
export function RequiredMarks({ t }) {
  return (
    <>
      <label>{t('name')} <span className="text-red-500">*</span></label>
      <span>{'*'}</span>
      <span>{" *"}</span>
      <div>{t('client')} *</div>
    </>
  );
}
