# 工资条发送应用

独立的飞书工资条发送应用。财务上传邮箱表和工资明细表，系统按姓名匹配邮箱，逐人生成并发送个人工资条。

## 本地运行

```bash
npm install
npm start
```

本地地址：

```text
http://127.0.0.1:3010
```

## 表格格式

邮箱表需要包含：

```text
姓名
邮箱
```

工资表支持当前导出的工资明细表格式：

```text
第 1 行：工资明细表标题
第 2 行：算薪归属年月
第 3 行：表头
第 4 行起：员工工资明细
```

系统按 `姓名` 匹配邮箱。没有重名时最简单；如果以后出现重名，再升级成 `姓名 + 部门` 或 `工号`。

工资条会自动展示工资表里新增的有效列，例如 `公积金缴纳`、`请假扣除`。以下内部列不会出现在邮件正文：

```text
序号
邮箱
工资方案
人员核算状态
```

## 飞书权限

最小权限：

```json
{
  "scopes": {
    "tenant": [
      "auth:user_access_token:read"
    ],
    "user": [
      "contact:user.base:readonly",
      "contact:user.email:readonly",
      "contact:user.phone:readonly",
      "contact:user.employee_id:readonly"
    ]
  }
}
```

## Render 环境变量

Render 会读取 `render.yaml` 创建服务。以下变量需要在 Render 控制台手动填写：

```text
BASE_URL=https://你的-render域名
SESSION_SECRET=一串随机长密码
FEISHU_APP_ID=飞书应用 App ID
FEISHU_APP_SECRET=飞书应用 App Secret
PAYROLL_FINANCE_NAME=财务姓名
PAYROLL_FINANCE_PHONE=财务手机号
PAYROLL_FINANCE_EMAIL=财务企业邮箱
PAYROLL_FINANCE_FEISHU_ID=财务飞书 ID，可选
SMTP_USER=财务企业邮箱
SMTP_PASS=财务邮箱 SMTP 授权码
MAIL_FROM_EMAIL=财务企业邮箱
PAYROLL_SEND_DELAY_MS=2000
```

`PAYROLL_SEND_DELAY_MS=2000` 表示每封工资条之间间隔 2 秒发送，避免短时间内触发企业邮箱频率限制。

Render 免费版会休眠，第一次打开可能需要等待约一分钟。上传文件和发送记录只作为临时数据使用，不作为长期工资档案保存。
