export interface ArtifactErrorSummary {
  title: string;
  detail: string;
  status?: number;
  code?: string;
  retryable: boolean;
}

interface ErrorDetails {
  status?: number;
  code?: string;
  message?: string;
}

function extractErrorDetails(error: unknown): ErrorDetails {
  if (!error || typeof error !== 'object') {
    return { message: typeof error === 'string' ? error : undefined };
  }
  const record = error as Record<string, unknown>;
  return {
    status: typeof record.status === 'number' ? record.status : undefined,
    code: typeof record.code === 'string' ? record.code : undefined,
    message: typeof record.message === 'string' ? record.message : undefined,
  };
}

export function describeArtifactError(error: unknown, locale: 'zh' | 'en'): ArtifactErrorSummary {
  const isEn = locale === 'en';
  const { status, code, message } = extractErrorDetails(error);

  if (status === 403) {
    if (code === 'artifact_forbidden') {
      return {
        title: isEn ? 'Sensitive file blocked' : '已拦截敏感文件',
        detail: isEn
          ? 'Security policy blocks previewing keys, credentials, environment files, and other sensitive paths.'
          : '出于安全策略，禁止预览密钥、凭据、环境变量等敏感文件。',
        status,
        code,
        retryable: false,
      };
    }
    if (code === 'artifact_not_referenced') {
      return {
        title: isEn ? 'File not referenced in session' : '文件未在会话中引用',
        detail: isEn
          ? 'Only files explicitly referenced in this session transcript can be previewed.'
          : '仅允许预览当前会话消息记录中真实引用过的文件路径。',
        status,
        code,
        retryable: false,
      };
    }
    if (code === 'artifact_not_regular_file') {
      return {
        title: isEn ? 'Unsupported file target' : '无法预览该路径',
        detail: isEn
          ? 'Only regular files and directories can be previewed (special device files, FIFOs, and sockets are blocked).'
          : '仅支持预览常规文件或目录（不支持特殊设备文件、命名管道或套接字）。',
        status,
        code,
        retryable: false,
      };
    }
    return {
      title: isEn ? 'Preview not permitted' : '无权预览该产物',
      detail: isEn
        ? 'Your current permission level or shared guest session does not allow reading this artifact.'
        : '当前访问权限或分享访客模式不允许读取该产物文件。',
      status,
      code,
      retryable: false,
    };
  }

  if (status === 404) {
    return {
      title: isEn ? 'File not found' : '文件不存在或已失效',
      detail: isEn
        ? 'The artifact no longer exists on its host device or its symlink is broken.'
        : '目标产物文件在原设备上不存在、已被移除或软链已失效。',
      status,
      code,
      retryable: true,
    };
  }

  if (status === 413 || code === 'artifact_too_large') {
    return {
      title: isEn ? 'File exceeds preview limit' : '文件超过预览大小上限',
      detail: isEn
        ? 'Files larger than 2 MiB (text/code), 5 MiB (images), or 20 MiB (PDF) cannot be previewed inline.'
        : '文本/代码产物上限 2 MiB，图片产物上限 5 MiB，PDF 产物上限 20 MiB，暂不支持在线预览。',
      status: status ?? 413,
      code: code ?? 'artifact_too_large',
      retryable: false,
    };
  }

  if (code === 'artifact_invalid_image') {
    return {
      title: isEn ? 'Invalid image file' : '图片文件无效',
      detail: isEn
        ? 'The target file does not contain a valid raster image and cannot be previewed.'
        : '目标文件不是有效的栅格图片，无法在线预览。',
      status: status ?? 415,
      code,
      retryable: false,
    };
  }

  if (code === 'artifact_invalid_pdf') {
    return {
      title: isEn ? 'Invalid PDF file' : 'PDF 文件内容无效',
      detail: isEn
        ? 'The target file is missing a valid PDF header and cannot be previewed as a PDF.'
        : '目标文件缺少有效的 PDF 文件头，无法作为 PDF 文档预览。',
      status: status ?? 415,
      code,
      retryable: false,
    };
  }

  if (status === 415 || code === 'artifact_unsupported_binary') {
    return {
      title: isEn ? 'Binary file not supported' : '暂不支持二进制文件预览',
      detail: isEn
        ? 'This file appears to be binary and cannot be rendered as text, image, or PDF.'
        : '检测到该文件为二进制格式，无法作为文本、图片或 PDF 渲染。',
      status: status ?? 415,
      code: code ?? 'artifact_unsupported_binary',
      retryable: false,
    };
  }

  if (status === 501 || code === 'artifact_unsupported') {
    return {
      title: isEn ? 'Artifact preview unsupported by node' : '远端节点暂不支持产物预览',
      detail: isEn
        ? 'The remote device hosting this session runs an older node version. Upgrade it to enable artifact previews.'
        : '该会话所在设备运行的是旧版节点，请升级节点后再试。',
      status: status ?? 501,
      code: code ?? 'artifact_unsupported',
      retryable: true,
    };
  }

  return {
    title: isEn ? 'Unable to load artifact' : '无法加载产物文件',
    detail:
      message ||
      (isEn
        ? 'An unexpected error occurred while reading the artifact.'
        : '读取目标产物时发生异常，请稍后重试。'),
    status,
    code,
    retryable: true,
  };
}
