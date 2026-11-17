/** "Managed in GitHub": shown wherever a GitHub-managed definition makes editing unavailable. */
import type { ReactNode } from 'react';
import type { Factory } from '../types';
import { isManagedInGitHub } from '../state/factories';
import { Icon } from './Icon';
import { ExternalLink, isSafeUrl } from './ui';

/**
 * Renders nothing for a definition this server manages. For one that lives in the team's
 * repository it says where, and that changes go through a pull request there.
 */
export function ManagedInGitHubNotice({ factory, children }: { factory: Factory; /** What cannot be done here, e.g. "Scorers are part of the definition." */ children?: ReactNode }) {
  if (!isManagedInGitHub(factory)) return null;
  const source = factory.x_wf.definition_source;
  return (
    <div className="banner managed-notice" role="note">
      <Icon name="branch" />
      <span>
        <strong>Managed in GitHub.</strong> {children ?? 'This definition is read-only here.'} It lives in{' '}
        {source.repo ? <code>{source.repo}</code> : 'the team’s repository'}
        {source.path ? (
          <>
            {' '}
            under <code>{source.path}</code>
          </>
        ) : null}{' '}
        on branch <code>{source.branch}</code>; change it there through a pull request.
      </span>
      {isSafeUrl(source.url) && <ExternalLink href={source.url}>Open in GitHub</ExternalLink>}
    </div>
  );
}
