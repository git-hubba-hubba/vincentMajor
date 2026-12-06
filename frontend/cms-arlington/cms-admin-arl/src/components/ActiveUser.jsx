import { IconText } from "./Icon";
import SiteText from "./SiteText";
function ActiveUser({ personObj, connected, onConnect, onInvite, onMessage, onViewProfile }) {
  return <article className="memberMaster">
    <div className="memberIntro"><button type="button" className="memberAvatarButton" onClick={onViewProfile} aria-label={`View ${personObj.name}’s profile`} aria-haspopup="dialog"><img src={personObj.img} alt={`${personObj.name} profile`} className="profileCircle"/><span aria-hidden="true"><IconText>↗</IconText></span></button><div className="memBox"><h2 className="memName abril-fatface-regular"><button type="button" className="memberNameButton" onClick={onViewProfile} aria-haspopup="dialog">{personObj.name}</button></h2>{personObj.occupation&&<p className="memOccupation">{personObj.occupation}</p>}<div className="memBiz">{personObj.company}</div><div className="memPosition">{personObj.position}</div></div></div>
    <button type="button" className="memberViewProfile" onClick={onViewProfile} aria-label={`View ${personObj.name}’s profile`} aria-haspopup="dialog"><SiteText section="ActiveUser">View profile</SiteText><span aria-hidden="true"><IconText>↗</IconText></span></button>
    <div className="memberExtras"><button className={connected?"connected":""} onClick={onConnect} title={connected?"Remove connection":"Add member as a connection"}><span><SiteText section="ActiveUser">{connected?"✓":"＋"}</SiteText></span><SiteText section="ActiveUser">{connected?"Connected":"Connect"}</SiteText></button><button onClick={onInvite} title="Invite member to an event"><span><IconText>◫</IconText></span><SiteText contentKey="ActiveUser.1fd9ae1607aa">{"Invite"}</SiteText></button><button onClick={onMessage} title="Send a direct message"><span><IconText>✉</IconText></span><SiteText contentKey="ActiveUser.2f77668a9dfb">{"Message"}</SiteText></button></div>
  </article>;
}

export default ActiveUser;
