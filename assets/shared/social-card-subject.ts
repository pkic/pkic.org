/**
 * What a page about people (a session and its speakers) puts on its share image: the context as the
 * label, its own title, one short line under it, and the people beside it. The publication renders it with
 * the same layout the working groups use for their chairs.
 */
export interface SocialCardPerson {
  name: string;
  title?: string;
  organization?: string;
  photo?: string | null;
}

export interface SocialCardSubject {
  label: string;
  title: string;
  line: string;
  people: readonly SocialCardPerson[];
}
