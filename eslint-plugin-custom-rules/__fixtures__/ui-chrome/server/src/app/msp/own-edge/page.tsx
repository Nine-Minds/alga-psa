import { Suspense } from 'react';

function OwnEdgePage({ rows }) {
  const list = rows.map((row) => { return <li className="p-1">{row}</li>; });
  if (!rows) return <div className="container mx-auto" />;
  if (rows.isLoading) return rows.isError ? <p className="pt-[10px]" /> : <p className={`sm:px-6 ${rows.look}`} />;
  return (
    <>
      <ThemeProvider>
        <Suspense fallback={null}>
          {rows.length > 0 && <main className="p-6"><ul className="p-2">{list}</ul></main>}
        </Suspense>
      </ThemeProvider>
    </>
  );
}

export default withSession(OwnEdgePage);
