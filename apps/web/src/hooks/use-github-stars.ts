import { useQuery } from '@tanstack/react-query'
import { GITHUB_REPO } from '@/lib/github-star'

/**
 * The repository's public star count, for social proof beside the star links.
 * Unauthenticated GitHub API calls are rate limited per IP, so the count is
 * cached for hours and simply left out when GitHub can't be reached
 * (air-gapped installs, rate limits).
 */
export function useGitHubStars(): number | null {
  const { data } = useQuery({
    queryKey: ['github-stars', GITHUB_REPO],
    queryFn: async ({ signal }) => {
      const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}`, {
        signal,
        headers: { Accept: 'application/vnd.github+json' },
      })
      if (!res.ok) throw new Error(`GitHub API ${res.status}`)
      const body = (await res.json()) as { stargazers_count?: unknown }
      return typeof body.stargazers_count === 'number' ? body.stargazers_count : null
    },
    staleTime: 6 * 60 * 60 * 1000,
    gcTime: 24 * 60 * 60 * 1000,
    retry: false,
    refetchOnWindowFocus: false,
  })
  return data ?? null
}
