// People's avatars in the admin's console: their picture, else their initial.
import { useState } from "preact/compat";
import * as cloudCss from "../styles/cloud.css.ts";

export function Avatar({ account, size = 24 }: { account: { name: string; email: string; picture: string }; size?: number }) {
  const label = account.name.trim() || account.email.trim();
  const letter = ([...label][0] ?? "?").toUpperCase();
  const [failedPicture, setFailedPicture] = useState<string | null>(null);
  const picture = account.picture.trim();
  return picture && failedPicture !== picture
    ? <img className={cloudCss.person} src={picture} alt="" width={size} height={size} referrerPolicy="no-referrer" onError={() => setFailedPicture(picture)} />
    : <span className={`${cloudCss.person} ${cloudCss.personLetter}`} style={{ width: size, height: size, fontSize: size * .45 }} aria-hidden="true">{letter}</span>;
}
