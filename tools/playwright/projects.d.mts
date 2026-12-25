export type ProjectName = 'game' | 'prototypes';

export interface ProjectInfo {
  name: ProjectName;
  /** 相对仓库根目录的工程目录 */
  dir: string;
  /** 端到端静态服务的默认端口 */
  port: number;
  /** 静态部署的子路径（端到端健康检查用） */
  basePath: string;
  /** 端到端测试用的构建输出目录 */
  dist: string;
  /** 单条用例的默认超时（毫秒） */
  timeout: number;
}

export interface ProjectOrigin extends ProjectInfo {
  origin: string;
}

export const DEFAULT_PROJECT: ProjectName;
export const PROJECTS: Readonly<Record<ProjectName, Readonly<Omit<ProjectInfo, 'name'>>>>;
export const PROJECT_NAMES: readonly ProjectName[];

export function resolveProject(name?: string): ProjectInfo;
export function projectOrigin(name?: string, env?: Record<string, string | undefined>): ProjectOrigin;
