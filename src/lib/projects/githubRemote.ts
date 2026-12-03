/*
 * `<owner>/<repo>` of a GitHub remote. Kept from the removed forge module
 * because project settings, task keys and bridge reports still name a
 * project's GitHub repository.
 */

const REPOSITORY_PART = /^[A-Za-z0-9_.-]+$/;

/** GitHub's own limits: an owner of at most 39 characters, a repository of at most 100. */
const MAX_REPOSITORY_OWNER = 39;
const MAX_REPOSITORY_NAME = 100;

function repositoryName(owner: string, repo: string): string | null {
  const name = repo.replace(/\.git$/i, "");
  return REPOSITORY_PART.test(owner) && REPOSITORY_PART.test(name) && owner.length <= MAX_REPOSITORY_OWNER && name.length <= MAX_REPOSITORY_NAME
    ? `${owner}/${name}`.toLowerCase() : null;
}

/** `<owner>/<repo>` of a GitHub remote in any form git writes it (the scp form
    `<user>@github.com:o/r.git`, `https://github.com/o/r`, `ssh://` URLs, the
    canonical `github.com/o/r`), else null. */
export function githubRepositoryOfRemote(remote: string | null | undefined): string | null {
  const value = remote?.trim();
  if (!value) return null;
  const match = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/\s]+@)?(?:www\.)?github\.com[:/]+([^/\s]+)\/([^/\s?#]+?)\/?$/i.exec(value);
  return match ? repositoryName(match[1]!, match[2]!) : null;
}
