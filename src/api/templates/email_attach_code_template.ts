export const subject = '[SNUCSE ID] 이메일 인증 코드';

const template = `
  <div>
    <meta charset="UTF-8">
    <div>
      <p align="center">
        <img height="80" src="https://bacchus-snu.github.io/static/bacchus.png">
        <img height="80" src="https://bacchus-snu.github.io/static/glass.png">
      </p>
    </div>
    <div width="50%" align="center">
      <p>
        SNUCSE ID 로그인을 마치려면 아래 인증 코드를 입력해 주세요.
      </p>
      <p style="font-size: 28px; font-weight: bold; letter-spacing: 6px;">VERIFICATION_CODE</p>
      <p>
        인증 코드는 10분 동안 유효합니다.<br>
        본인이 요청하지 않았다면 이 메일을 무시해 주세요.
      </p>
    </div>
  </div>
  `;

export default template;
