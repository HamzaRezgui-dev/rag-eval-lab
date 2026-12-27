/** The colored band under the navigation: the page's h1 and what belongs to it. */
export function PageHead({
  title,
  crumbs,
  children,
}: {
  title: string;
  crumbs?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <div className="page-head">
      <div className="wrap">
        {crumbs && <p className="crumbs">{crumbs}</p>}
        <h1>{title}</h1>
        {children}
      </div>
    </div>
  );
}
