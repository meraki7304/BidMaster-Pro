import { AlertCircle, CheckCircle2, X } from 'lucide-react';

export interface AdminFeedback {
  type: 'success' | 'error';
  text: string;
}

// 管理中心操作结果提示：放在操作发起处（板块顶部、抽屉底栏上方等），可手动关闭
export default function AdminFeedbackCallout({
  feedback,
  onClose,
}: {
  feedback: AdminFeedback;
  onClose: () => void;
}) {
  return (
    <div
      className={`bm-callout ${feedback.type === 'success' ? 'bm-callout-success' : 'bm-callout-danger'}`}
      style={{ alignItems: 'center', justifyContent: 'space-between' }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
        {feedback.type === 'success' ? <CheckCircle2 size={15} /> : <AlertCircle size={15} />}
        <span>{feedback.text}</span>
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label="关闭提示"
        className="bm-btn bm-btn-ghost bm-btn-sm bm-btn-icon"
        style={{ width: '24px', height: '24px', flexShrink: 0 }}
      >
        <X size={14} />
      </button>
    </div>
  );
}
