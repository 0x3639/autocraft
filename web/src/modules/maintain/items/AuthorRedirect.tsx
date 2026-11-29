// An author's page is the Items list; the list has no author filter.
import { Navigate } from "react-router-dom";

export function AuthorRedirect() {

  return <Navigate replace to="/items" />;
}
