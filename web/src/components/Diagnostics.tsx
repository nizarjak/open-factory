/** Definition problems, each linking to the offending file in the Definition editor. */
import { Link } from 'react-router-dom';
import type { Diagnostic, Factory } from '../types';
import { diagnosticsOf, type ApiError } from '../api/client';
import { plural } from '../lib/format';
import { Icon } from './Icon';

export function definitionLink(factoryUid: string, file?: string): string {
  const base = `/f/${encodeURIComponent(factoryUid)}/definition`;
  return file ? `${base}?file=${encodeURIComponent(file)}` : base;
}

export function DiagnosticItem({ diagnostic, factoryUid, onOpenFile }: { diagnostic: Diagnostic; factoryUid?: string; onOpenFile?: (file: string) => void }) {
  const where = (
    <>
      {diagnostic.file}
      {diagnostic.path ? ` · ${diagnostic.path}` : ''}
    </>
  );
  return (
    <li className={`diag diag--${diagnostic.severity}`}>
      <span className="diag__sev">{diagnostic.severity}</span>
      <span className="diag__msg">{diagnostic.message}</span>
      {diagnostic.file &&
        (onOpenFile ? (
          <button type="button" className="link-btn diag__file" onClick={() => onOpenFile(diagnostic.file)}>
            {where}
          </button>
        ) : factoryUid ? (
          <Link className="diag__file" to={definitionLink(factoryUid, diagnostic.file)}>
            {where}
          </Link>
        ) : (
          <span className="diag__file">{where}</span>
        ))}
    </li>
  );
}

/**
 * A failed mutation: the message, plus the definition problems when the server
 * refused the change as invalid (in which case nothing was written).
 */
export function ApiProblems({ error, factoryUid }: { error: ApiError | undefined | null; factoryUid?: string }) {
  if (!error) return null;
  const diagnostics = diagnosticsOf(error);
  return (
    <div className="problems" role="alert">
      <p className="form-error">
        {error.message}
        {diagnostics.length > 0 && !/nothing was/i.test(error.message) ? ' Nothing was written.' : ''}
      </p>
      {diagnostics.length > 0 && (
        <ul className="diag-list">
          {diagnostics.map((d, i) => (
            <DiagnosticItem key={i} diagnostic={d} factoryUid={factoryUid} />
          ))}
        </ul>
      )}
    </div>
  );
}

/** Prominent banner for a factory whose definition has problems. Renders nothing when clean. */
export function DiagnosticsBanner({ factory, diagnostics }: { factory: Factory; diagnostics: readonly Diagnostic[] }) {
  const valid = factory.x_wf.valid;
  if (valid && diagnostics.length === 0) return null;
  const errors = diagnostics.filter((d) => d.severity === 'error').length;
  const warnings = diagnostics.length - errors;
  const serious = !valid || errors > 0;
  return (
    <section className={serious ? 'diag-banner diag-banner--error' : 'diag-banner'} aria-label="Definition diagnostics">
      <div className="diag-banner__head">
        <Icon name="warning" />
        <strong>
          {!valid
            ? 'The latest definition is invalid. The last valid version is still running.'
            : serious
              ? 'The definition has errors.'
              : 'The definition has warnings.'}
        </strong>
        <span className="muted">
          {[errors > 0 ? plural(errors, 'error') : '', warnings > 0 ? plural(warnings, 'warning') : ''].filter(Boolean).join(', ')}
        </span>
        <Link className="btn btn--sm" to={definitionLink(factory.uid, diagnostics[0]?.file)}>
          Open Definition
        </Link>
      </div>
      {diagnostics.length > 0 && (
        <ul className="diag-list">
          {diagnostics.map((d, i) => (
            <DiagnosticItem key={i} diagnostic={d} factoryUid={factory.uid} />
          ))}
        </ul>
      )}
    </section>
  );
}
