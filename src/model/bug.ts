export interface Bug {
  type?: string;
  rank?: number;
  priority?: string;
  category?: string;
  abbrev?: string;
  message?: string;
  longMessage?: string;
  categoryDescription?: string;
  annotationMessages?: string[];
  shortDescription?: string;
  longDescription?: string;
  detailHtml?: string;
  helpUri?: string;
  categoryAbbrev?: string;
  cweId?: number;
  instanceHash?: string;
  className?: string;
  methodClassName?: string;
  methodName?: string;
  methodSignature?: string;
  fieldName?: string;
  sourceFile?: string;
  startLine?: number;
  endLine?: number;
  locationOrigin?: unknown;
  /** The reported location and primary method share a class in an application JAR. */
  jarMethodLocation?: true;
  realSourcePath?: string;
  fullPath?: string;
}
